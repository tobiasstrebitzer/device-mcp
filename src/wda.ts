import { createHash } from 'node:crypto'
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { ensureDir, isCheckout, loadConfig, paths, readJson, repoDir, resolveDevice, type Branding } from './config.ts'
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

/** The pinned release: the newer of the one shipped in wda/lock.json and one pinned locally by `update`. */
export function readLock(): Lock {
  const locks = [paths.lock, paths.localLock].filter((f) => existsSync(f)).map((f) => readJson<Lock>(f))
  const best = locks.reduce<Lock | undefined>((a, b) => (!a || newer(semver(b.tag), semver(a.tag)) ? b : a), undefined)
  if (!best) throw new Error('No WebDriverAgent release pinned: run `device-mcp update` first.')
  return best
}

/** In a checkout `update` moves the shipped pin (to commit); in an npm install it pins in the state dir. */
export async function update(): Promise<{ from?: string; to: Lock; file: string }> {
  const from = (() => {
    try {
      return readLock().tag
    } catch {
      return undefined
    }
  })()
  const to = await latestRelease()
  const file = isCheckout ? paths.lock : paths.localLock
  ensureDir(join(file, '..'))
  writeFileSync(file, `${JSON.stringify(to, null, 2)}\n`)
  return { from, to, file }
}

export type Stamp = { version: string; tag: string; commit: string; team: string; bundleId: string; inputs: string }

const stampFile = () => join(paths.build, 'device-mcp.json')

/** Hash of everything we layer on top of upstream, so a changed patch or icon triggers a rebuild. */
function inputsHash(): string {
  const hash = createHash('sha256')
  for (const root of [paths.branding, paths.overlay, paths.patches]) {
    if (!existsSync(root)) continue
    const files = statSync(root).isDirectory()
      ? readdirSync(root, { recursive: true, encoding: 'utf8' }).map((f) => join(root, f)).filter((f) => statSync(f).isFile()).sort()
      : [root]
    for (const f of files) hash.update(relative(repoDir, f)).update(readFileSync(f))
  }
  return hash.digest('hex').slice(0, 16)
}

export function wantedStamp(): Stamp {
  const config = loadConfig()
  const lock = readLock()
  const { version } = readJson<{ version: string }>(join(repoDir, 'package.json'))
  return { version, tag: lock.tag, commit: lock.commit, team: config.team, bundleId: config.bundleId, inputs: inputsHash() }
}

/** Why the current build is out of date, or undefined when it matches the pin, team, bundle id and our changes. */
export function staleReason(): string | undefined {
  const app = runnerApp()
  if (!existsSync(app) || !existsSync(stampFile())) return 'not built yet'
  const have = readJson<Stamp>(stampFile())
  const want = wantedStamp()
  if (have.tag !== want.tag || have.commit !== want.commit) return `built ${have.tag}, pinned ${want.tag}`
  if (have.team !== want.team || have.bundleId !== want.bundleId) return `built for ${have.bundleId} (${have.team}), configured ${want.bundleId} (${want.team})`
  if (have.inputs !== want.inputs) return 'branding, overlay or patches changed'
  return undefined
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

/** Plain-language next steps for the xcodebuild failures new users hit. */
function buildHint(logFile: string): string {
  const text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
  if (/is not installed\. To use with Xcode|download and install the platform/i.test(text)) {
    return '\nThe iOS platform is missing: run `xcodebuild -downloadPlatform iOS` (or Xcode > Settings > Components).'
  }
  if (/No Account for Team|No accounts? (with|found)|not logged in/i.test(text)) {
    return '\nXcode has no account for this team: Xcode > Settings > Accounts, add your Apple ID.'
  }
  if (/is not available|cannot be registered to your development team|failed to register bundle identifier/i.test(text)) {
    return '\nThe bundle id is taken: set another "bundleId" in config.json and build again.'
  }
  if (/device .* (is not|isn.t) registered|Your team has no devices/i.test(text)) {
    return '\nConnect the phone by USB (unlocked) so Xcode can register it with your team, then build again.'
  }
  return ''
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
    throw new Error(`xcodebuild failed, full log in ${logFile}\n${err.message}${buildHint(logFile)}`)
  })
  if (!result.includes('TEST BUILD SUCCEEDED')) throw new Error(`xcodebuild did not report success, see ${logFile}`)
  const app = runnerApp()
  await brand(app, branding)
  writeFileSync(stampFile(), `${JSON.stringify(wantedStamp(), null, 2)}\n`)
  return { tag: readLock().tag, app, seconds: Math.round((Date.now() - started) / 1000) }
}
