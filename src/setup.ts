import { spawn } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { createAction } from '@silkweave/core'
import { z } from 'zod'
import { defaultBundleId, isCheckout, listDevices, loadConfig, paths, readConfigFile, repoDir, resolveDevice, saveConfig, type Device } from './config.ts'
import { run } from './exec.ts'
import { recorderCheck, recorderCompiled } from './recorder.ts'
import { start } from './runner.ts'
import { build, staleReason } from './wda.ts'

// `setup` walks a new user from nothing to a connected agent; `doctor` runs the same checks without changing anything.

const out = (line = '') => process.stderr.write(`${line}\n`)
const paint = (code: number) => (s: string) => (process.stderr.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s)
const green = paint(32)
const red = paint(31)
const yellow = paint(33)
const dim = paint(2)

type Fix = { text: string; command?: string[] }
type Result = { ok: boolean; warn?: boolean; detail?: string; fix?: Fix }
type Check = { name: string; run: () => Promise<Result> }

const ok = (detail?: string): Result => ({ ok: true, detail })
const fail = (fix: Fix, detail?: string): Result => ({ ok: false, fix, detail })
const warn = (fix: Fix, detail?: string): Result => ({ ok: false, warn: true, fix, detail })

async function succeeds(cmd: string, args: string[]): Promise<string | undefined> {
  const r = await run(cmd, args).catch(() => undefined)
  return r && r.code === 0 ? r.stdout.trim() || 'ok' : undefined
}

// ---------------------------------------------------------------------------------------------------------------
// Signing teams

export type Team = { id: string; name: string }

/** Teams with a valid Apple Development identity (certificate + private key) in the keychain. */
export async function signingTeams(): Promise<Team[]> {
  const identities = (await succeeds('security', ['find-identity', '-v', '-p', 'codesigning'])) ?? ''
  const valid = new Set([...identities.matchAll(/\)\s+([0-9A-F]{40})\s+"(Apple Development|iPhone Developer)/g)].map((m) => m[1]))
  const pems = (await succeeds('security', ['find-certificate', '-a', '-Z', '-p', '-c', 'Apple Development'])) ?? ''
  const teams = new Map<string, Team>()
  for (const m of pems.matchAll(/SHA-1 hash: ([0-9A-F]{40})\s+(-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----)/g)) {
    if (!valid.has(m[1]!)) continue
    const cert = new X509Certificate(m[2]!)
    if (new Date(cert.validTo) < new Date()) continue
    const id = /^OU=(.+)$/m.exec(cert.subject)?.[1]
    const name = /^O=(.+)$/m.exec(cert.subject)?.[1] ?? /^CN=(.+)$/m.exec(cert.subject)?.[1] ?? id
    if (id && !teams.has(id)) teams.set(id, { id, name: name ?? id })
  }
  return [...teams.values()]
}

// ---------------------------------------------------------------------------------------------------------------
// MCP client registration

/** The command an MCP client should run, matching how this copy was installed. */
export async function mcpCommand(): Promise<string[]> {
  if (isCheckout) return ['node', join(repoDir, 'src', 'cli.ts'), 'mcp']
  // Installed globally: the device-mcp on PATH is this copy. Otherwise (npx, project install) go through npx.
  const onPath = await succeeds('which', ['device-mcp'])
  const real = (f: string) => {
    try {
      return realpathSync(f)
    } catch {
      return f
    }
  }
  const viaNpx = process.env.npm_command === 'exec' || (process.argv[1] && real(process.argv[1]).includes('/_npx/'))
  if (!viaNpx && onPath && process.argv[1] && real(onPath) === real(process.argv[1])) return ['device-mcp', 'mcp']
  return ['npx', '-y', 'device-mcp', 'mcp']
}

const quote = (args: string[]) => args.map((a) => (/^[\w./@:=-]+$/.test(a) ? a : `"${a}"`)).join(' ')

// ---------------------------------------------------------------------------------------------------------------
// Checks

const xcodeApp = '/Applications/Xcode.app/Contents/Developer'

const system: Check[] = [
  {
    name: 'macOS',
    run: async () => (process.platform === 'darwin' ? ok() : fail({ text: 'Device MCP needs a Mac: Xcode builds and signs the runner.' })),
  },
  {
    name: 'Node',
    run: async () => {
      const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
      return major > 22 || (major === 22 && minor >= 12) ? ok(process.versions.node) : fail({ text: 'Install Node 22.12 or newer (https://nodejs.org).' }, process.versions.node)
    },
  },
  {
    name: 'Xcode',
    run: async () => {
      const dir = await succeeds('xcode-select', ['-p'])
      if (!dir || dir.includes('CommandLineTools')) {
        if (existsSync(xcodeApp)) return fail({ text: 'Xcode is installed but not selected.', command: ['sudo', 'xcode-select', '-s', xcodeApp] }, dir)
        return fail({ text: 'Install Xcode from the App Store, open it once, then check again.', command: ['open', 'macappstore://apps.apple.com/app/id497799835'] })
      }
      const version = await succeeds('xcodebuild', ['-version'])
      return version ? ok(version.split('\n')[0]) : fail({ text: `xcodebuild does not run (${dir}). Open Xcode once.` })
    },
  },
  {
    name: 'Xcode license and first launch',
    run: async () => {
      const license = await succeeds('xcodebuild', ['-license', 'check'])
      const first = await succeeds('xcodebuild', ['-checkFirstLaunchStatus'])
      if (license && first) return ok()
      return fail({ text: 'Accept the Xcode license and install its components.', command: ['sudo', 'xcodebuild', '-runFirstLaunch'] })
    },
  },
  {
    name: 'iOS SDK',
    run: async () => {
      const sdk = await succeeds('xcrun', ['--sdk', 'iphoneos', '--show-sdk-version'])
      return sdk ? ok(`iOS ${sdk}`) : fail({ text: 'Download the iOS platform (several GB).', command: ['xcodebuild', '-downloadPlatform', 'iOS'] })
    },
  },
  {
    name: 'git',
    run: async () => {
      const v = await succeeds('git', ['--version'])
      return v ? ok(v.replace('git version ', '')) : fail({ text: 'Install the command line tools.', command: ['xcode-select', '--install'] })
    },
  },
]

const signingFix: Fix = {
  text: [
    'No Apple Development certificate in your keychain. A free Apple ID works:',
    '  1. Xcode > Settings > Accounts > + > Apple ID, and sign in',
    '  2. Select the team, click Manage Certificates > + > Apple Development',
  ].join('\n'),
  command: ['open', '-a', 'Xcode'],
}

const signing: Check = {
  name: 'Signing certificate',
  run: async () => {
    const teams = await signingTeams()
    return teams.length ? ok(teams.map((t) => `${t.name} (${t.id})`).join(', ')) : fail(signingFix)
  },
}

const teamConfigured: Check = {
  name: 'Signing team',
  run: async () => {
    try {
      const config = loadConfig()
      return ok(`${config.team}, bundle id ${config.bundleId}`)
    } catch {
      return fail({ text: 'No team chosen yet: run `device-mcp setup`.' })
    }
  },
}

function pickPhone(devices: Device[]): Device | undefined {
  const phones = devices.filter((d) => d.kind === 'iPhone')
  return phones.find((d) => d.transport === 'wired') ?? phones[0] ?? devices[0]
}

const phonePaired: Check = {
  name: 'iPhone paired',
  run: async () => {
    const all = await listDevices({ all: true }).catch(() => [])
    const config = (() => {
      try {
        return loadConfig()
      } catch {
        return undefined
      }
    })()
    if (config?.device) {
      const d = await resolveDevice(config).catch(() => undefined)
      if (d) return ok(`${d.name} (iOS ${d.os}, ${d.transport})`)
    }
    const paired = pickPhone(all.filter((d) => d.paired))
    if (paired) return ok(`${paired.name} (iOS ${paired.os}, ${paired.transport})`)
    const unpaired = all.find((d) => !d.paired)
    if (unpaired) {
      return fail({ text: `${unpaired.name} is connected but not paired. Unlock it and tap Trust when it asks.`, command: ['xcrun', 'devicectl', 'manage', 'pair', '--device', unpaired.udid] })
    }
    return fail({ text: 'Connect the iPhone by USB, unlock it and tap Trust on "Trust This Computer?".' })
  },
}

const developerMode: Check = {
  name: 'Developer Mode',
  run: async () => {
    const phone = pickPhone(await listDevices().catch(() => []))
    if (!phone) return fail({ text: 'Pair the iPhone first.' })
    if (phone.developerMode === 'enabled') return ok()
    return fail({
      text: [
        `Turn on Developer Mode on ${phone.name}: Settings > Privacy & Security > Developer Mode, then restart the phone`,
        'and confirm after it boots. (The switch appears once the phone has been connected to this Mac with Xcode installed.)',
      ].join('\n'),
    }, phone.developerMode)
  },
}

const runnerBuilt: Check = {
  name: 'Runner build',
  run: async () => {
    try {
      const reason = staleReason()
      return reason ? fail({ text: 'Build the runner: `device-mcp build`.' }, reason) : ok()
    } catch (err) {
      return fail({ text: (err as Error).message })
    }
  },
}

const AUTH = ['not asked yet', 'restricted', 'denied', 'allowed']

const recordingReady: Check = {
  name: 'Screen recording',
  run: async () => {
    const ffmpeg = await succeeds('ffmpeg', ['-version'])
    const brew = await succeeds('which', ['brew'])
    const ffmpegFix: Fix = { text: 'Frames (measuring recordings) needs ffmpeg.', command: brew ? ['brew', 'install', 'ffmpeg'] : undefined }
    if (!recorderCompiled()) return warn(ffmpeg ? { text: 'The recorder is compiled on first use (or by `device-mcp setup`).' } : ffmpegFix, 'not set up')
    const check = await recorderCheck().catch(() => undefined)
    const auth = check ? (AUTH[check.authorization] ?? String(check.authorization)) : 'unknown'
    if (check?.authorization === 2 || check?.authorization === 1) {
      return warn({ text: 'Recording needs camera access for the app that runs device-mcp (Terminal, your editor or MCP client): System Settings > Privacy & Security > Camera.' }, `camera ${auth}`)
    }
    if (!ffmpeg) return warn(ffmpegFix, `camera ${auth}, no ffmpeg`)
    return ok(`camera ${auth}, ffmpeg`)
  },
}

const mcpRegistered: Check = {
  name: 'Claude Code',
  run: async () => {
    if (!(await succeeds('which', ['claude']))) return warn({ text: 'Claude Code not found; add the server to your MCP client by hand (see setup).' })
    if (await succeeds('claude', ['mcp', 'get', 'device'])) return ok('MCP server "device" registered')
    return warn({ text: 'Not registered yet.', command: ['claude', 'mcp', 'add', 'device', '--scope', 'user', '--', ...(await mcpCommand())] })
  },
}

const allChecks = [...system, signing, teamConfigured, phonePaired, developerMode, runnerBuilt, recordingReady, mcpRegistered]

function print(name: string, r: Result) {
  const mark = r.ok ? green('✓') : r.warn ? yellow('!') : red('✗')
  out(`${mark} ${name}${r.detail ? dim(`  ${r.detail}`) : ''}`)
}

function printFix(fix: Fix) {
  for (const line of fix.text.split('\n')) out(`    ${line}`)
  if (fix.command) out(`    ${dim('$')} ${quote(fix.command)}`)
}

// ---------------------------------------------------------------------------------------------------------------
// Interactive setup

type Prompt = { ask: (q: string) => Promise<string>; close: () => void }

function prompt(): Prompt {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  return { ask: (q) => rl.question(q), close: () => rl.close() }
}

async function confirm(p: Prompt, q: string, yes = true): Promise<boolean> {
  const a = (await p.ask(`${q} ${yes ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase()
  return a ? a.startsWith('y') : yes
}

function runInherit(cmd: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: 'inherit' })
    child.on('error', () => resolve(1))
    child.on('close', (code) => resolve(code ?? 1))
  })
}

/** Run a check until it passes: offer its command, or wait while the person fixes it by hand. */
async function until(p: Prompt, check: Check): Promise<Result> {
  for (;;) {
    const r = await check.run()
    print(check.name, r)
    if (r.ok || r.warn || !r.fix) return r
    printFix(r.fix)
    if (r.fix.command && (await confirm(p, `    Run it now?`))) {
      await runInherit(r.fix.command)
      continue
    }
    const a = (await p.ask('    Press Enter to check again, or q to quit: ')).trim().toLowerCase()
    if (a === 'q') throw new Error(`Setup stopped at "${check.name}". Run \`device-mcp setup\` again when it is fixed.`)
  }
}

async function chooseTeam(p: Prompt, teams: Team[]): Promise<Team> {
  const current = readConfigFile().team
  const known = teams.find((t) => t.id === current)
  if (known) return known
  if (teams.length === 1) return teams[0]!
  out('    Which team should sign the runner?')
  teams.forEach((t, i) => out(`      ${i + 1}) ${t.name} (${t.id})`))
  for (;;) {
    const n = Number((await p.ask(`    Team [1-${teams.length}]: `)).trim())
    if (teams[n - 1]) return teams[n - 1]!
  }
}

export async function setup(): Promise<Record<string, string>> {
  if (!process.stdin.isTTY) throw new Error('Run `device-mcp setup` in a terminal: it asks questions. `device-mcp doctor` checks without asking.')
  const p = prompt()
  try {
    out('\nDevice MCP setup: checks this Mac and the phone, builds the runner and connects your agent.\n')
    for (const check of system) await until(p, check)

    await until(p, signing)
    const team = await chooseTeam(p, await signingTeams())
    const file = readConfigFile()
    const bundleId = typeof file.bundleId === 'string' && file.team === team.id ? file.bundleId : defaultBundleId(team.id)
    if (file.team !== team.id || file.bundleId !== bundleId) saveConfig({ team: team.id, bundleId })
    print('Signing team', ok(`${team.name} (${team.id}), bundle id ${bundleId}`))

    await until(p, phonePaired)
    await until(p, developerMode)

    const stale = await runnerBuilt.run()
    print(runnerBuilt.name, stale)
    if (!stale.ok) {
      if (await confirm(p, '    Build it now? Takes 1-3 minutes, the first time Xcode may ask for keychain access.')) {
        const r = await build()
        print(runnerBuilt.name, ok(`${r.tag} in ${r.seconds} s`))
      } else {
        out('    Later: `device-mcp build`')
      }
    }

    // Optional: screen recording (compile the helper, ask for camera access once, ffmpeg for Frames)
    try {
      const check = await recorderCheck({ request: true })
      print('Screen recording', check.authorization === 3 ? ok('camera allowed') : warn({ text: '' }, `camera ${AUTH[check.authorization] ?? check.authorization}`))
      if (check.authorization !== 3) {
        out('    Recording needs camera access for this app: System Settings > Privacy & Security > Camera.')
      }
    } catch (err) {
      print('Screen recording', warn({ text: '' }, (err as Error).message))
    }
    const rec = await recordingReady.run()
    if (!rec.ok && rec.fix?.command && (await confirm(p, `    ${rec.fix.text} Install it (${quote(rec.fix.command)})?`, false))) {
      await runInherit(rec.fix.command)
    }

    out('')
    out('On the phone: Settings > Developer > Enable UI Automation must be on.')
    if (!staleReason() && (await confirm(p, 'Start the runner now? It opens the runner app briefly and the phone may ask for its passcode.', false))) {
      try {
        const r = await start()
        print('Runner', ok(`${r.reused ? 'already running' : 'started'} on ${r.device}, ${r.url}`))
      } catch (err) {
        print('Runner', fail({ text: (err as Error).message }))
        printFix({ text: (err as Error).message })
      }
    }

    out('')
    const command = await mcpCommand()
    const claude = await mcpRegistered.run()
    print(mcpRegistered.name, claude)
    if (!claude.ok && claude.fix?.command && (await confirm(p, `    Register it for all your projects (${quote(claude.fix.command)})?`))) {
      const code = await runInherit(claude.fix.command)
      print(mcpRegistered.name, code === 0 ? ok('registered') : fail({ text: 'claude mcp add failed' }))
    }
    out('')
    out('Other MCP clients: add a stdio server with this command:')
    out(`    ${quote(command)}`)
    out(dim(`    { "mcpServers": { "device": { "command": "${command[0]}", "args": ${JSON.stringify(command.slice(1))} } } }`))
    out('')
    out('Then ask your agent: "Take a screenshot of my phone and tell me which app is open."')
    return { done: 'setup complete', mcp: quote(command), config: paths.config }
  } finally {
    p.close()
  }
}

export async function doctor(): Promise<{ ok: number; failed: string[]; warnings: string[] }> {
  const failed: string[] = []
  const warnings: string[] = []
  let passed = 0
  for (const check of allChecks) {
    const r = await check.run()
    print(check.name, r)
    if (r.ok) passed++
    else {
      ;(r.warn ? warnings : failed).push(check.name)
      if (r.fix) printFix(r.fix)
    }
  }
  return { ok: passed, failed, warnings }
}

export const setupAction = createAction({
  name: 'setup',
  description: 'Set up everything: check Xcode, signing and the phone, choose a team, build the runner and register the MCP server.',
  input: z.object({}),
  run: () => setup(),
})

export const doctorAction = createAction({
  name: 'doctor',
  description: 'Check this Mac, the phone and the build without changing anything.',
  kind: 'query',
  input: z.object({}),
  run: () => doctor(),
})
