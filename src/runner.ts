import { spawn } from 'node:child_process'
import { existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, loadConfig, paths, resolveDevice } from './config.ts'
import { WdaClient } from './client.ts'
import { run } from './exec.ts'
import { xctestrun } from './wda.ts'

type RunState = { udid: string; url: string; runnerPid: number; proxyPid?: number; startedAt: string }

const stateFile = () => join(paths.run, 'state.json')
export const runnerLog = () => join(paths.run, 'runner.log')

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readState(): RunState | undefined {
  if (!existsSync(stateFile())) return undefined
  return JSON.parse(readFileSync(stateFile(), 'utf8')) as RunState
}

export function detach(cmd: string, args: string[], log: string): number {
  const fd = openSync(log, 'a')
  const child = spawn(cmd, args, { detached: true, stdio: ['ignore', fd, fd] })
  child.unref()
  if (!child.pid) throw new Error(`Could not start ${cmd}`)
  return child.pid
}

function runnerFailure(): string | undefined {
  if (!existsSync(runnerLog())) return undefined
  const text = readFileSync(runnerLog(), 'utf8')
  const failed = /Testing failed:\s*\n\s*(.+)/.exec(text)?.[1]
  if (!failed) return undefined
  if (failed.includes('enabling automation mode')) {
    return `${failed}\nOn the phone: Settings > Developer > Enable UI Automation, keep the phone unlocked, enter the passcode if asked.`
  }
  if (failed.includes('not been explicitly trusted') || failed.includes('Untrusted Developer')) {
    return `${failed}\nOn the phone: Settings > General > VPN & Device Management, trust the developer certificate.`
  }
  return failed
}

export async function start(): Promise<{ url: string; device: string; reused: boolean }> {
  const config = loadConfig()
  const state = readState()
  const current = state && alive(state.runnerPid) ? new WdaClient(state.url) : undefined
  if (state && current && (await current.ready()) && (await current.authorized())) {
    return { url: state.url, device: state.udid, reused: true }
  }
  await stop()
  const device = await resolveDevice(config)
  const testrun = xctestrun()
  ensureDir(paths.run)
  writeFileSync(runnerLog(), '')
  const wired = device.transport === 'wired'
  // The forward is this CLI running `__forward` in the background (argv[1] is src/cli.ts or the installed bin)
  const proxyPid = wired
    ? detach(process.execPath, [process.argv[1]!, '__forward', String(config.port), device.udid], join(paths.run, 'forward.log'))
    : undefined
  const runnerPid = detach('xcodebuild', ['test-without-building', '-xctestrun', testrun, '-destination', `id=${device.udid}`], runnerLog())
  const next: RunState = { udid: device.udid, url: `http://127.0.0.1:${config.port}`, runnerPid, proxyPid, startedAt: new Date().toISOString() }
  writeFileSync(stateFile(), JSON.stringify(next, null, 2))
  for (let i = 0; i < 90; i++) {
    if (!wired) {
      const lan = /ServerURLHere->(\S+?)<-ServerURLHere/.exec(readFileSync(runnerLog(), 'utf8'))?.[1]
      if (lan && lan !== next.url) {
        next.url = lan
        writeFileSync(stateFile(), JSON.stringify(next, null, 2))
      }
    }
    if (await new WdaClient(next.url).ready()) return { url: next.url, device: `${device.name} (iOS ${device.os}, ${wired ? 'USB' : 'Wi-Fi'})`, reused: false }
    const failure = runnerFailure() ?? (proxyPid && !alive(proxyPid) ? `the port forward exited, see ${join(paths.run, 'forward.log')}` : undefined)
    if (failure || !alive(runnerPid)) {
      await stop()
      throw new Error(`WebDriverAgent did not start: ${failure ?? 'xcodebuild exited'}\nLog: ${runnerLog()}`)
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  const locked = readFileSync(runnerLog(), 'utf8').includes('because the device is locked')
  if (locked) throw new Error('The phone is locked: unlock it and run start again (the runner keeps waiting meanwhile).')
  throw new Error(`WebDriverAgent not reachable after 90 s. Log: ${runnerLog()}`)
}

export async function stop(): Promise<boolean> {
  const state = readState()
  let stopped = false
  for (const pid of state ? [state.runnerPid, state.proxyPid] : []) {
    if (pid && alive(pid)) {
      process.kill(pid, 'SIGTERM')
      stopped = true
    }
  }
  if (!state) {
    const r = await run('pkill', ['-f', `test-without-building -xctestrun ${paths.build}`])
    stopped = r.code === 0
  }
  rmSync(stateFile(), { force: true })
  rmSync(join(paths.run, 'session'), { force: true })
  return stopped
}

export function wdaUrl(port: number): string {
  return running()?.url ?? `http://127.0.0.1:${port}`
}

export function running(): RunState | undefined {
  const state = readState()
  return state && alive(state.runnerPid) ? state : undefined
}
