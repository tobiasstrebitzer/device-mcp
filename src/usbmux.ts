import { createConnection, createServer, type Socket } from 'node:net'

// Port forward to a USB-connected device through macOS's usbmuxd, replacing libimobiledevice's iproxy.
// Protocol: 16-byte header (length, version 1, type 8 = plist, tag) followed by an XML plist. After a successful
// Connect the socket carries the raw TCP stream of the device port.

const SOCKET = '/var/run/usbmuxd'

type Plist = string | number | boolean | Plist[] | { [key: string]: Plist }

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')

function encode(msg: Record<string, string | number>): string {
  const body = Object.entries(msg)
    .map(([k, v]) => `<key>${escapeXml(k)}</key>${typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${escapeXml(v)}</string>`}`)
    .join('')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${body}</dict></plist>\n`
}

/** Minimal XML plist reader: enough for usbmuxd replies (dict, array, string, integer, real, bool, data, date). */
export function parsePlist(xml: string): Plist {
  const body = xml.replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>/g, '')
  const tokens = [...body.matchAll(/<(\/?)([a-zA-Z]+)[^>]*?(\/?)>|([^<]+)/g)].filter((m) => m[2] || m[4]?.trim())
  let i = 0
  const text = () => {
    const t = tokens[i]
    if (t && t[4] !== undefined) {
      i++
      return unescapeXml(t[4])
    }
    return ''
  }
  const value = (): Plist => {
    const t = tokens[i++]
    if (!t || !t[2]) throw new Error('Malformed plist')
    const name = t[2]
    if (t[3]) return name === 'true' ? true : name === 'false' ? false : name === 'dict' ? {} : name === 'array' ? [] : ''
    if (name === 'plist') {
      const v = value()
      i++
      return v
    }
    if (name === 'dict') {
      const out: Record<string, Plist> = {}
      while (tokens[i] && tokens[i]![1] !== '/') {
        i++ // <key>
        const key = text()
        i++ // </key>
        out[key] = value()
      }
      i++
      return out
    }
    if (name === 'array') {
      const out: Plist[] = []
      while (tokens[i] && tokens[i]![1] !== '/') out.push(value())
      i++
      return out
    }
    const raw = text()
    i++
    if (name === 'integer' || name === 'real') return Number(raw)
    return name === 'data' ? raw.replace(/\s+/g, '') : raw
  }
  return value()
}

function open(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(SOCKET)
    sock.once('connect', () => resolve(sock))
    sock.once('error', reject)
  })
}

let tag = 0

function send(sock: Socket, msg: Record<string, string | number>) {
  const payload = Buffer.from(encode({ ClientVersionString: 'device-mcp', ProgName: 'device-mcp', kLibUSBMuxVersion: 3, ...msg }))
  const header = Buffer.alloc(16)
  header.writeUInt32LE(16 + payload.length, 0)
  header.writeUInt32LE(1, 4)
  header.writeUInt32LE(8, 8)
  header.writeUInt32LE(++tag, 12)
  sock.write(Buffer.concat([header, payload]))
}

/** Read one reply; anything after it stays on the socket (after Connect that is the device's stream). */
function receive(sock: Socket): Promise<Record<string, Plist>> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const cleanup = () => {
      sock.off('data', onData)
      sock.off('error', onError)
      sock.off('close', onClose)
    }
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length < 16) return
      const length = buf.readUInt32LE(0)
      if (buf.length < length) return
      cleanup()
      sock.pause()
      const rest = buf.subarray(length)
      if (rest.length) sock.unshift(rest)
      try {
        resolve(parsePlist(buf.subarray(16, length).toString('utf8')) as Record<string, Plist>)
      } catch (err) {
        reject(err)
      }
    }
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onClose = () => {
      cleanup()
      reject(new Error('usbmuxd closed the connection'))
    }
    sock.on('data', onData)
    sock.on('error', onError)
    sock.on('close', onClose)
  })
}

export type MuxDevice = { id: number; udid: string; connection: string }

const normalize = (udid: string) => udid.replace(/-/g, '').toLowerCase()

export async function muxDevices(): Promise<MuxDevice[]> {
  const sock = await open()
  try {
    send(sock, { MessageType: 'ListDevices' })
    const reply = await receive(sock)
    const list = (reply.DeviceList ?? []) as Array<{ DeviceID: number; Properties: Record<string, Plist> }>
    return list.map((d) => ({ id: d.DeviceID, udid: String(d.Properties.SerialNumber ?? ''), connection: String(d.Properties.ConnectionType ?? '') }))
  } finally {
    sock.destroy()
  }
}

async function findDevice(udid: string): Promise<MuxDevice> {
  const hits = (await muxDevices()).filter((d) => normalize(d.udid) === normalize(udid))
  const hit = hits.find((d) => d.connection === 'USB') ?? hits[0]
  if (!hit) throw new Error(`Device ${udid} is not connected by USB`)
  return hit
}

const RESULTS: Record<number, string> = { 1: 'bad command', 2: 'bad device', 3: 'connection refused', 6: 'bad version' }

export async function connect(udid: string, port: number): Promise<Socket> {
  const device = await findDevice(udid)
  const sock = await open()
  send(sock, { MessageType: 'Connect', DeviceID: device.id, PortNumber: ((port & 0xff) << 8) | (port >> 8) })
  const reply = await receive(sock)
  const code = Number(reply.Number ?? -1)
  if (code !== 0) {
    sock.destroy()
    throw new Error(`usbmuxd: ${RESULTS[code] ?? `result ${code}`} connecting to port ${port}`)
  }
  return sock
}

/** Listen on 127.0.0.1:localPort and relay every connection to devicePort on the phone. Runs until killed. */
export function forward(localPort: number, udid: string, devicePort = 8100): Promise<void> {
  const log = (msg: string) => process.stdout.write(`${new Date().toISOString()} ${msg}\n`)
  return new Promise((_, reject) => {
    const server = createServer((client) => {
      client.pause()
      connect(udid, devicePort).then(
        (remote) => {
          client.on('error', () => remote.destroy())
          remote.on('error', () => client.destroy())
          client.on('close', () => remote.destroy())
          remote.on('close', () => client.destroy())
          client.pipe(remote)
          remote.pipe(client)
        },
        (err: Error) => {
          log(err.message)
          client.destroy()
        },
      )
    })
    server.once('error', reject)
    server.listen(localPort, '127.0.0.1', () => log(`forwarding 127.0.0.1:${localPort} -> ${udid}:${devicePort}`))
  })
}
