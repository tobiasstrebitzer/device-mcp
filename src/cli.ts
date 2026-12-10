#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { listDevices, loadConfig, paths, resolveDevice } from './config.ts'
import { client, frontmost, screen, screenshot, tapText, tree, waitFor } from './device.ts'
import { UNAUTHORIZED_HINT } from './client.ts'
import { serve } from './mcp.ts'
import { running, runnerLog, start, stop } from './runner.ts'
import { build, readLock, update } from './wda.ts'

const usage = `device-mcp: drive a physical iPhone through WebDriverAgent

Setup
  update                     pin the latest WebDriverAgent release in wda/lock.json
  build                      fetch the pinned release, apply wda/overlay + wda/patches, build and sign
  devices                    paired iOS devices
Runner
  start | stop | status
Control (points)
  shot [name] [--scale N] [--png]
  tree [--all]
  tap X Y | tap-text TEXT [--type T] [--index N] [--exact]
  hold X Y [SECONDS] | swipe X1 Y1 X2 Y2 [SECONDS] | type TEXT
  button home|volumeUp|volumeDown | wait TEXT [--timeout S] [--gone]
  launch|activate|terminate BUNDLE_ID
MCP
  mcp                        serve the MCP tools over stdio
State: ${paths.config} (team, device, port)`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    scale: { type: 'string' },
    png: { type: 'boolean' },
    all: { type: 'boolean' },
    type: { type: 'string' },
    index: { type: 'string' },
    exact: { type: 'boolean' },
    timeout: { type: 'string' },
    gone: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
})

const [cmd, ...args] = positionals
const num = (s: string | undefined, name: string): number => {
  const n = Number(s)
  if (s === undefined || Number.isNaN(n)) throw new Error(`${name} must be a number`)
  return n
}
const out = (s: unknown) => process.stdout.write(`${typeof s === 'string' ? s : JSON.stringify(s, null, 2)}\n`)
const front = async (msg: string) => out(`${msg} (frontmost: ${await frontmost()})`)

async function main() {
  switch (cmd) {
    case 'update': {
      const r = await update()
      return out(r.from === r.to.tag ? `Already on ${r.to.tag}` : `${r.from ?? 'none'} -> ${r.to.tag} (${r.to.commit.slice(0, 8)}). Run \`device-mcp build\`.`)
    }
    case 'build': {
      const r = await build()
      return out(`Built ${r.tag} in ${r.seconds} s: ${r.app}`)
    }
    case 'devices':
      return out((await listDevices()).map((d) => `${d.name}  ${d.kind}  iOS ${d.os}  ${d.udid}  ${d.transport}`).join('\n'))
    case 'start': {
      const r = await start()
      return out(r.reused ? `Already running on ${r.url}` : `Started on ${r.device}, ${r.url}`)
    }
    case 'stop':
      return out((await stop()) ? 'Stopped' : 'Was not running')
    case 'status': {
      const config = loadConfig()
      const lock = (() => {
        try {
          return readLock().tag
        } catch {
          return 'not pinned'
        }
      })()
      const device = await resolveDevice(config).then((d) => `${d.name} (iOS ${d.os}, ${d.transport})`, (e: Error) => e.message)
      const up = await client().ready()
      const authorized = up && (await client().authorized())
      out(`wda: ${lock}\ndevice: ${device}\nrunner: ${up ? (authorized ? 'up' : `up but not authorized, ${UNAUTHORIZED_HINT}`) : running() ? 'starting' : 'stopped'} (${client().base}, log ${runnerLog()})`)
      if (authorized) {
        const s = await screen()
        out(`screen: ${s.width}x${s.height} pt @${s.scale}x\nfrontmost: ${await frontmost()}`)
      }
      return
    }
    case 'shot': {
      const s = await screenshot({ name: args[0], scale: values.scale ? num(values.scale, 'scale') : undefined, format: values.png ? 'png' : 'jpeg' })
      return out(s.file)
    }
    case 'tree':
      return out(await tree({ all: values.all }))
    case 'tap':
      await client().tap(num(args[0], 'X'), num(args[1], 'Y'))
      return front(`tapped ${args[0]},${args[1]}`)
    case 'tap-text': {
      if (!args[0]) throw new Error('tap-text needs TEXT')
      const r = await tapText(args[0], { type: values.type, exact: values.exact, index: values.index ? num(values.index, 'index') : undefined })
      return front(`tapped ${r.element} at ${r.x},${r.y}`)
    }
    case 'hold':
      await client().longPress(num(args[0], 'X'), num(args[1], 'Y'), args[2] ? num(args[2], 'SECONDS') : 1)
      return front('held')
    case 'swipe':
      await client().drag(num(args[0], 'X1'), num(args[1], 'Y1'), num(args[2], 'X2'), num(args[3], 'Y2'), args[4] ? num(args[4], 'SECONDS') : 0.3)
      return front('swiped')
    case 'type':
      if (args[0] === undefined) throw new Error('type needs TEXT')
      await client().type(args[0])
      return front(`typed ${args[0].length} characters`)
    case 'button': {
      const name = args[0]
      if (name !== 'home' && name !== 'volumeUp' && name !== 'volumeDown') throw new Error('button home|volumeUp|volumeDown')
      await client().pressButton(name)
      return front(`pressed ${name}`)
    }
    case 'wait': {
      if (!args[0]) throw new Error('wait needs TEXT')
      const ms = await waitFor(args[0], { timeout: values.timeout ? num(values.timeout, 'timeout') : undefined, gone: values.gone })
      return out(`${values.gone ? 'gone' : 'present'} after ${(ms / 1000).toFixed(1)} s`)
    }
    case 'launch':
    case 'activate':
    case 'terminate':
      if (!args[0]) throw new Error(`${cmd} needs BUNDLE_ID`)
      await client()[cmd](args[0])
      return front(`${cmd} ${args[0]}`)
    case 'mcp':
      return serve()
    default:
      out(usage)
      if (cmd && cmd !== 'help' && !values.help) process.exitCode = 1
  }
}

main().catch((err: Error) => {
  process.stderr.write(`${err.message}\n`)
  process.exitCode = 1
})
