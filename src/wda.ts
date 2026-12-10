import { cpSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, loadConfig, paths, readJson, resolveDevice, type Branding } from './config.ts'
import { must } from './exec.ts'

const upstream = 'https://github.com/appium/appium-ios'
const tagPrefix = 'appium-webdriveragent@'
const subdir = 'packages/webdriveragent'

export type Lock = { repo: string; tag: string; commit: string }

const log = (msg: string) => process.stderr.write(`${msg}\n`)

function semver(tag: string): number[] {
  return tag.slice(tagPrefix.length).split('.').map(Number)
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0)
  return false
}

export async function latestRelease(): Promise<Lock> {
  const out = await must('git', ['ls-remote', '--tags', upstream, `refs/tags/${tagPrefix}*`])
  let best: Lock | undefined
  for (const line of out.trim().split('\n')) {
    const [commit, ref] = line.split('\t')
    if (!commit || !ref?.endsWith('^{}')) continue
    const tag = ref.slice('refs/tags/'.length, -3)
    if (!/^\d+\.\d+\.\d+$/.test(tag.slice(tagPrefix.length))) continue
    if (!best || newer(semver(tag), semver(best.tag))) best = { repo: upstream, tag, commit }
  }
  if (!best) throw new Error(`No ${tagPrefix} release tags found on ${upstream}`)
  return best
}

export function readLock(): Lock {
  if (!existsSync(paths.lock)) throw new Error('No wda/lock.json yet: run `device-mcp update` first.')
  return readJson<Lock>(paths.lock)
}

export async function update(): Promise<{ from?: string; to: Lock }> {
  const from = existsSync(paths.lock) ? readLock().tag : undefined
  const to = await latestRelease()
  writeFileSync(paths.lock, `${JSON.stringify(to, null, 2)}\n`)
  return { from, to }
}

async function fetchSource(lock: Lock): Promise<string> {
  const dir = join(paths.sources, lock.commit)
  const pkg = join(dir, subdir)
  if (existsSync(join(pkg, 'WebDriverAgent.xcodeproj'))) return pkg
  rmSync(dir, { recursive: true, force: true })
  ensureDir(paths.sources)
  log(`fetching ${lock.tag} (${lock.commit.slice(0, 8)})`)
  await must('git', ['clone', '--quiet', '--depth', '1', '--filter=blob:none', '--sparse', '--branch', lock.tag, lock.repo, dir])
  await must('git', ['sparse-checkout', 'set', subdir], { cwd: dir })
  const head = (await must('git', ['rev-parse', 'HEAD'], { cwd: dir })).trim()
  if (head !== lock.commit) throw new Error(`${lock.tag} resolved to ${head}, lock says ${lock.commit}`)
  return pkg
}

export async function prepare(): Promise<string> {
  const lock = readLock()
  const source = await fetchSource(lock)
  rmSync(paths.work, { recursive: true, force: true })
  cpSync(source, paths.work, { recursive: true })
  if (existsSync(paths.overlay)) {
    cpSync(paths.overlay, paths.work, { recursive: true })
    log('applied overlay')
  }
  const patches = existsSync(paths.patches) ? readdirSync(paths.patches).filter((f) => f.endsWith('.patch')).sort() : []
  for (const patch of patches) {
    try {
      await must('git', ['apply', '--whitespace=nowarn', join(paths.patches, patch)], { cwd: paths.work })
    } catch (err) {
      throw new Error(`Patch ${patch} no longer applies to ${lock.tag}. Fix or drop it.\n${(err as Error).message}`)
    }
    log(`applied ${patch}`)
  }
  return paths.work
}

export function runnerApp(): string {
  return join(paths.build, 'Build/Products/Debug-iphoneos/WebDriverAgentRunner-Runner.app')
}

export function xctestrun(): string {
  const dir = join(paths.build, 'Build/Products')
  const file = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('.xctestrun')) : undefined
  if (!file) throw new Error('WebDriverAgent is not built yet: run `device-mcp build`.')
  return join(dir, file)
}

async function brand(app: string, branding: Branding) {
  const plist = join(app, 'Info.plist')
  await must('plutil', ['-replace', 'CFBundleDisplayName', '-string', branding.displayName, plist])
  // Without a launch screen iOS runs the app letterboxed, which squeezes the welcome screen into a card.
  await must('plutil', ['-replace', 'UILaunchScreen', '-dictionary', plist])
  const sig = await must('sh', ['-c', `codesign -dvv "${app}" 2>&1`])
  const identity = /Authority=(.+)/.exec(sig)?.[1]
  if (!identity) throw new Error(`Cannot read the signing identity of ${app}`)
  await must('codesign', ['--force', '--sign', identity, '--preserve-metadata=entitlements,requirements,flags', '--generate-entitlement-der', app])
}

export async function build(): Promise<{ tag: string; app: string; seconds: number }> {
  const started = Date.now()
  const config = loadConfig()
  const branding = readJson<Branding>(paths.branding)
  const work = await prepare()
  const device = await resolveDevice(config).catch(() => undefined)
  const destination = device ? `id=${device.udid}` : 'generic/platform=iOS'
  log(`building for ${device ? device.name : 'any iOS device'} (team ${config.team}, ${config.bundleId})`)
  ensureDir(paths.run)
  const logFile = join(paths.run, 'build.log')
  const result = await must('sh', [
    '-c',
    [
      'xcodebuild build-for-testing',
      '-project WebDriverAgent.xcodeproj -scheme WebDriverAgentRunner',
      `-destination '${destination}'`,
      `-derivedDataPath '${paths.build}'`,
      `DEVELOPMENT_TEAM=${config.team} CODE_SIGN_STYLE=Automatic`,
      `PRODUCT_BUNDLE_IDENTIFIER=${config.bundleId}`,
      '-allowProvisioningUpdates',
      // analyzer notes can follow the result banner, so grep for it instead of relying on the tail
      `> '${logFile}' 2>&1; code=$?; grep -h '^\\*\\* ' '${logFile}'; tail -5 '${logFile}'; exit $code`,
    ].join(' '),
  ], { cwd: work }).catch((err: Error) => {
    throw new Error(`xcodebuild failed, full log in ${logFile}\n${err.message}`)
  })
  if (!result.includes('TEST BUILD SUCCEEDED')) throw new Error(`xcodebuild did not report success, see ${logFile}`)
  const app = runnerApp()
  await brand(app, branding)
  return { tag: readLock().tag, app, seconds: Math.round((Date.now() - started) / 1000) }
}
