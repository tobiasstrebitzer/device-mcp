import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { must } from './exec.ts'

export const repoDir = dirname(dirname(fileURLToPath(import.meta.url)))
export const wdaDir = join(repoDir, 'wda')
export const stateDir = process.env.DEVICE_MCP_HOME ?? join(homedir(), '.device-mcp')
/** Running from a git checkout (development) rather than an npm install. */
export const isCheckout = existsSync(join(repoDir, '.git'))

export const paths = {
  config: join(stateDir, 'config.json'),
  sources: join(stateDir, 'sources'),
  work: join(stateDir, 'work'),
  build: join(stateDir, 'build'),
  run: join(stateDir, 'run'),
  shots: join(stateDir, 'shots'),
  recordings: join(stateDir, 'recordings'),
  bin: join(stateDir, 'bin'),
  lock: join(wdaDir, 'lock.json'),
  localLock: join(stateDir, 'lock.json'),
  branding: join(wdaDir, 'branding.json'),
  overlay: join(wdaDir, 'overlay'),
  patches: join(wdaDir, 'patches'),
}

export type Config = {
  team: string
  device?: string
  port: number
  bundleId: string
}

export type Branding = { displayName: string; bundleId: string }

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

export function loadConfig(): Config {
  const branding = readJson<Branding>(paths.branding)
  const file = existsSync(paths.config) ? readJson<Partial<Config>>(paths.config) : {}
  const team = process.env.DEVICE_MCP_TEAM ?? file.team
  if (!team) {
    throw new Error(
      `No signing team. Run \`device-mcp setup\`, or write {"team":"<TEAM_ID>"} to ${paths.config} ` +
        '(the OU of your Apple Development certificate).',
    )
  }
  return {
    team,
    device: process.env.DEVICE_MCP_DEVICE ?? file.device,
    port: Number(process.env.DEVICE_MCP_PORT ?? file.port ?? 8100),
    bundleId: file.bundleId ?? defaultBundleId(team),
  }
}

/** A bundle id belongs to the first team that registers it, so each team gets its own. */
export function defaultBundleId(team: string): string {
  return `${readJson<Branding>(paths.branding).bundleId}.${team.toLowerCase()}`
}

export function readConfigFile(): Record<string, unknown> {
  return existsSync(paths.config) ? readJson<Record<string, unknown>>(paths.config) : {}
}

/** Merge keys into config.json (it holds the token, so it stays private). */
export function saveConfig(patch: Record<string, unknown>) {
  ensureDir(stateDir)
  writeFileSync(paths.config, `${JSON.stringify({ ...readConfigFile(), ...patch }, null, 2)}\n`, { mode: 0o600 })
  chmodSync(paths.config, 0o600)
}

/** Bearer token for the HTTP servers: DEVICE_MCP_TOKEN, else "token" in config.json (generated on first use). */
export function serverToken(): string {
  if (process.env.DEVICE_MCP_TOKEN) return process.env.DEVICE_MCP_TOKEN
  const file = readConfigFile()
  if (typeof file.token === 'string' && file.token) return file.token
  const token = randomBytes(24).toString('base64url')
  saveConfig({ token })
  return token
}

type DevicectlDevice = {
  identifier: string
  deviceProperties: { name: string; osVersionNumber?: string; developerModeStatus?: string }
  hardwareProperties: { udid: string; platform: string; deviceType: string }
  connectionProperties: { pairingState?: string; tunnelState?: string; transportType?: string }
}

export type Device = {
  udid: string
  name: string
  os: string
  kind: string
  transport: string
  paired: boolean
  developerMode?: string
}

/** iOS devices this Mac knows about, paired or not (pass all: true to include unpaired ones). */
export async function listDevices(opts: { all?: boolean } = {}): Promise<Device[]> {
  const out = join(tmpdir(), `device-mcp-devices-${process.pid}.json`)
  await must('xcrun', ['devicectl', 'list', 'devices', '--quiet', '--json-output', out])
  const devices = readJson<{ result: { devices: DevicectlDevice[] } }>(out).result.devices
  rmSync(out, { force: true })
  return devices
    .filter((d) => d.hardwareProperties.platform === 'iOS')
    .map((d) => ({
      udid: d.hardwareProperties.udid,
      name: d.deviceProperties.name,
      os: d.deviceProperties.osVersionNumber ?? '?',
      kind: d.hardwareProperties.deviceType,
      transport: d.connectionProperties.transportType ?? 'unavailable',
      paired: d.connectionProperties.pairingState === 'paired',
      developerMode: d.deviceProperties.developerModeStatus,
    }))
    .filter((d) => opts.all || d.paired)
}

export async function resolveDevice(config: Config): Promise<Device> {
  const devices = await listDevices()
  if (config.device) {
    const hit = devices.find((d) => d.udid === config.device || d.name === config.device)
    if (!hit) throw new Error(`Device "${config.device}" is not paired with this Mac.`)
    return hit
  }
  const phones = devices.filter((d) => d.kind === 'iPhone')
  const pick = phones.find((d) => d.transport === 'wired') ?? phones[0] ?? devices[0]
  if (!pick) throw new Error('No paired iOS device. Connect the phone by USB and trust this Mac.')
  return pick
}
