import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, loadConfig, paths, readJson, repoDir, resolveDevice } from './config.ts'
import { gestureListeners } from './client.ts'
import { client } from './device.ts'
import { must, run } from './exec.ts'
import { alive, detach } from './runner.ts'

// Screen recording over USB with recorder/rec.swift (QuickTime's capture path), compiled on first use.
// Actions taken while recording are logged with their time, and saved next to the video as <name>.json.

const source = join(repoDir, 'recorder', 'rec.swift')
const binary = () => join(paths.bin, 'rec')

export function recorderCompiled(): boolean {
  return existsSync(binary())
}
const stateFile = () => join(paths.run, 'record.json')
const eventsFile = () => join(paths.run, 'record-events.jsonl')
const logFile = () => join(paths.run, 'record.log')

type RecordState = { pid: number; file: string; udid: string; startedAt: number; scale?: number }
/** t: seconds into the video when the command was sent to WDA; done: when WDA confirmed it (the touch is in between). */
export type RecordEvent = { t: number; done?: number; action: string; input?: unknown }
export type Sidecar = { file: string; udid: string; startedAt: number; scale?: number; events: RecordEvent[] }

/** Compile the recorder when it is missing or its source changed (about 2 s). */
export async function recorderBinary(): Promise<string> {
  const hash = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16)
  const stamp = `${binary()}.hash`
  if (existsSync(binary()) && existsSync(stamp) && readFileSync(stamp, 'utf8') === hash) return binary()
  ensureDir(paths.bin)
  await must('xcrun', ['swiftc', '-O', source, '-o', binary()]).catch((err: Error) => {
    throw new Error(`Could not compile the recorder (needs Xcode): ${err.message}`)
  })
  writeFileSync(stamp, hash)
  return binary()
}

export type RecorderCheck = { authorization: number; devices: { name: string; id: string }[] }

/** Camera authorization (3 = allowed, 2 = denied, 0 = not asked yet) and capture devices; request asks once. */
export async function recorderCheck(opts: { request?: boolean } = {}): Promise<RecorderCheck> {
  const out = await must(await recorderBinary(), ['--check', ...(opts.request ? ['--request'] : [])])
  return JSON.parse(out.trim().split('\n').pop()!) as RecorderCheck
}

function readState(): RecordState | undefined {
  if (!existsSync(stateFile())) return undefined
  const state = readJson<RecordState>(stateFile())
  if (alive(state.pid)) return state
  rmSync(stateFile(), { force: true })
  return undefined
}

export function recording(): RecordState | undefined {
  return readState()
}

/** Log an action against the running recording (no-op when not recording). */
export function markEvent(action: string, input?: unknown, at = Date.now(), acked?: number) {
  if (!existsSync(stateFile())) return
  appendFileSync(eventsFile(), `${JSON.stringify({ at, acked, action, input })}\n`)
}

// Every touch and app command is logged when it is sent, not when the action started: TapText first walks the
// accessibility tree, which can take seconds.
gestureListeners.push((e) => markEvent(e.action, e.input, e.sent, e.acked))

export async function recordStart(opts: { name?: string; maxSeconds?: number } = {}): Promise<{ file: string; device: string }> {
  const current = readState()
  if (current) throw new Error(`Already recording to ${current.file}. Stop it first.`)
  const device = await resolveDevice(loadConfig())
  if (device.transport !== 'wired') throw new Error(`Recording needs the phone on USB (${device.name} is on ${device.transport}).`)
  const bin = await recorderBinary()
  const scale = await client().screen().then((s) => s.scale, () => undefined)
  const name = (opts.name ?? new Date().toISOString().replace(/[:.]/g, '-')).replace(/[^\w.-]/g, '_')
  const file = join(ensureDir(paths.recordings), name.endsWith('.mov') ? name : `${name}.mov`)
  ensureDir(paths.run)
  writeFileSync(logFile(), '')
  rmSync(eventsFile(), { force: true })
  const pid = detach(bin, [file, device.udid, String(opts.maxSeconds ?? 300)], logFile())
  for (let i = 0; i < 100; i++) {
    const log = readFileSync(logFile(), 'utf8')
    const started = /RECORDING (\d+)/.exec(log)?.[1]
    if (started) {
      const state: RecordState = { pid, file, udid: device.udid, startedAt: Number(started), scale }
      writeFileSync(stateFile(), JSON.stringify(state, null, 2))
      return { file, device: device.name }
    }
    const error = /ERROR (.+)/.exec(log)?.[1]
    if (error || !alive(pid)) throw new Error(`Recording did not start: ${error ?? 'the recorder exited'}. Log: ${logFile()}`)
    await new Promise((r) => setTimeout(r, 200))
  }
  process.kill(pid, 'SIGTERM')
  throw new Error(`Recording did not start within 20 s. Log: ${logFile()}`)
}

export type RecordResult = { file: string; seconds?: number; frames?: number; size?: string; events: RecordEvent[]; sidecar: string }

export async function recordStop(): Promise<RecordResult> {
  const state = readState()
  if (!state) throw new Error('Not recording.')
  process.kill(state.pid, 'SIGINT')
  for (let i = 0; i < 75 && alive(state.pid); i++) await new Promise((r) => setTimeout(r, 200))
  const log = readFileSync(logFile(), 'utf8')
  rmSync(stateFile(), { force: true })
  if (alive(state.pid)) process.kill(state.pid, 'SIGKILL')
  if (!/DONE /.test(log) || !existsSync(state.file)) {
    throw new Error(`Recording did not finish: ${/ERROR (.+)/.exec(log)?.[1] ?? 'no file written'}. Log: ${logFile()}`)
  }
  const events: RecordEvent[] = existsSync(eventsFile())
    ? readFileSync(eventsFile(), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { at: number; acked?: number; action: string; input?: unknown })
        .map((e) => ({
          t: Math.round(e.at - state.startedAt) / 1000,
          ...(e.acked ? { done: Math.round(e.acked - state.startedAt) / 1000 } : {}),
          action: e.action,
          input: e.input,
        }))
    : []
  rmSync(eventsFile(), { force: true })
  const sidecar = state.file.replace(/\.mov$/, '.json')
  const data: Sidecar = { file: state.file, udid: state.udid, startedAt: state.startedAt, scale: state.scale, events }
  writeFileSync(sidecar, `${JSON.stringify(data, null, 2)}\n`)
  const probe = await probeVideo(state.file).catch(() => undefined)
  return {
    file: state.file,
    seconds: probe?.seconds,
    frames: probe?.frames,
    size: probe ? `${probe.width}x${probe.height}` : `${Math.round(statSync(state.file).size / 1024)} KB`,
    events,
    sidecar,
  }
}

export type Probe = { width: number; height: number; seconds: number; frames: number }

/** Video size, duration and frame count (needs ffprobe). */
export async function probeVideo(file: string): Promise<Probe> {
  const r = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=width,height,duration,nb_read_packets', '-of', 'json', file])
  if (r.code !== 0) throw new Error(`ffprobe failed: ${r.stderr.trim()}`)
  const s = (JSON.parse(r.stdout) as { streams: Array<Record<string, string | number>> }).streams[0]
  if (!s) throw new Error(`No video stream in ${file}`)
  return { width: Number(s.width), height: Number(s.height), seconds: Math.round(Number(s.duration) * 1000) / 1000, frames: Number(s.nb_read_packets) }
}

/** "event 2610-2750 ms: tap {...}": sent to WDA - confirmed by WDA, in video time. */
export const eventText = (e: RecordEvent) =>
  `event ${(e.t * 1000).toFixed(0)}${e.done !== undefined ? `-${(e.done * 1000).toFixed(0)}` : ''} ms: ${e.action}${e.input ? ` ${JSON.stringify(e.input)}` : ''}`

export function readSidecar(file: string): Sidecar | undefined {
  const sidecar = file.replace(/\.mov$/, '.json')
  return existsSync(sidecar) ? readJson<Sidecar>(sidecar) : undefined
}
