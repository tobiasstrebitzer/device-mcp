import { readFileSync } from 'node:fs'
import { type Action, createAction, resource, SilkweaveError, type ToolResult } from '@silkweave/core'
import { z } from 'zod'
import { UNAUTHORIZED_HINT } from './client.ts'
import { listDevices, loadConfig, resolveDevice } from './config.ts'
import { client, frontmost, resetClient, screen, screenshot, tapText, tree, waitFor } from './device.ts'
import { running, runnerLog, start, stop } from './runner.ts'
import { build, readLock, update } from './wda.ts'
import { frames, framesText, type FramesResult } from './frames.ts'
import { markEvent, recording, recordStart, recordStop, type RecordResult } from './recorder.ts'

// Device actions are served over every transport (CLI, MCP stdio/HTTP, REST). Setup actions are CLI-only.

const ASK_FIRST = 'Ask the phone\'s owner first.'

type Done = { done: string; frontmost: string; screenshot?: string; mimeType?: string }

/** Let the UI settle, then report the frontmost app (and a screenshot when asked). */
async function after(done: string, settle: number, shot?: boolean): Promise<Done> {
  if (settle > 0) await new Promise((r) => setTimeout(r, settle * 1000))
  const result: Done = { done, frontmost: await frontmost() }
  if (shot) {
    const s = await screenshot()
    result.screenshot = s.file
    result.mimeType = s.mime
  }
  return result
}

/** MCP only: attach the screenshot as an image block instead of a file path the model cannot open. */
function doneResult(r: Done): ToolResult {
  const content: ToolResult['content'] = [{ type: 'text', text: `${r.done}. Frontmost app: ${r.frontmost}` }]
  if (r.screenshot && r.mimeType) content.push({ type: 'image', data: readFileSync(r.screenshot).toString('base64'), mimeType: r.mimeType })
  return { content }
}

const x = z.coerce.number().describe('x in points')
const y = z.coerce.number().describe('y in points')
const withShot = z.boolean().describe('Return a screenshot after the action').default(false)

export const status = createAction({
  name: 'status',
  description: 'Device, runner state, screen size and frontmost app.',
  kind: 'query',
  input: z.object({}),
  run: async () => {
    const wda = (() => {
      try {
        return readLock().tag
      } catch {
        return 'not pinned'
      }
    })()
    const device = await resolveDevice(loadConfig()).then((d) => `${d.name} (iOS ${d.os}, ${d.udid}, ${d.transport})`, (e: Error) => e.message)
    const up = await client().ready()
    const authorized = up && (await client().authorized())
    const runner = up ? (authorized ? 'up' : `up but not authorized: ${UNAUTHORIZED_HINT}`) : running() ? 'starting' : 'stopped'
    const result: Record<string, string> = { wda, device, runner, url: client().base, log: runnerLog() }
    const rec = recording()
    if (rec) result.recording = rec.file
    if (authorized) {
      const s = await screen()
      result.screen = `${s.width}x${s.height} pt @${s.scale}x`
      result.frontmost = await frontmost()
    }
    return result
  },
})

export const startRunner = createAction({
  name: 'start',
  description: `Start WebDriverAgent on the phone (briefly shows the runner app; the phone may ask for its passcode). ${ASK_FIRST}`,
  input: z.object({}),
  run: async () => {
    const r = await start()
    resetClient()
    return { done: r.reused ? 'already running' : `started on ${r.device}`, url: r.url }
  },
})

export const stopRunner = createAction({
  name: 'stop',
  description: 'Stop WebDriverAgent and the port forward.',
  input: z.object({}),
  annotations: { destructiveHint: true },
  run: async () => {
    const stopped = await stop()
    resetClient()
    return { done: stopped ? 'stopped' : 'was not running' }
  },
})

export const takeScreenshot = createAction({
  name: 'screenshot',
  description: 'Screenshot of the phone, also saved under ~/.device-mcp/shots. scale 1 (default) = one pixel per point, cheapest; 2 or 3 for small text.',
  kind: 'query',
  input: z.object({
    name: z.string().optional().describe('File name without extension (default: timestamp)'),
    scale: z.coerce.number().min(0.5).max(3).describe('Pixels per point').default(1),
    format: z.enum(['jpeg', 'png']).describe('jpeg (smaller) or png').default('jpeg'),
    quality: z.coerce.number().min(10).max(100).describe('JPEG quality').default(70),
  }),
  args: ['name'],
  run: async (input, context) => {
    const s = await screenshot(input)
    const taps = s.scale === 1 ? '' : ` (divide by ${s.scale} for taps)`
    // The CLI adapter would write a resource's bytes to a piped stdout; the file is already saved, so print its path.
    if (context.getOptional<string>('adapter') === 'cli') return { file: s.file, width: s.width, height: s.height, scale: s.scale }
    return resource(s.data, { mimeType: s.mime, name: s.file, description: `${s.width}x${s.height} px, ${s.scale} px per point${taps}. Saved ${s.file}` })
  },
})

export const uiTree = createAction({
  name: 'tree',
  description: 'Compact accessibility tree of the frontmost app: type, "label | name | value", @center x,y (tap target) and size, in points.',
  kind: 'query',
  input: z.object({ all: z.boolean().describe('Include unlabeled containers and off-screen elements').default(false) }),
  run: async ({ all }) => ({ tree: (await tree({ all })) || '(empty tree)' }),
  toolResult: (r) => ({ content: [{ type: 'text', text: r.tree }] }),
})

export const tap = createAction({
  name: 'tap',
  description: 'Tap at a point.',
  input: z.object({ x, y, screenshot: withShot }),
  args: ['x', 'y'],
  run: async (a) => {
    await client().tap(a.x, a.y)
    return after(`Tapped ${a.x},${a.y}`, 0.4, a.screenshot)
  },
  toolResult: doneResult,
})

export const tapTextAction = createAction({
  name: 'tapText',
  description: 'Tap the element whose label, name or value matches text (exact matches first, then substring; smallest element wins). Prefer this over guessing coordinates.',
  input: z.object({
    text: z.string().describe('Text to match'),
    exact: z.boolean().describe('Only exact matches').default(false),
    type: z.string().optional().describe('Element type filter, e.g. Button, TextField, StaticText'),
    index: z.coerce.number().int().min(0).optional().describe('Pick the n-th match (0-based)'),
    screenshot: withShot,
  }),
  args: ['text'],
  run: async (a) => {
    const r = await tapText(a.text, a)
    return after(`Tapped ${r.element} at ${r.x},${r.y}`, 0.4, a.screenshot)
  },
  toolResult: doneResult,
})

export const doubleTap = createAction({
  name: 'doubleTap',
  description: 'Double-tap at a point.',
  input: z.object({ x, y, screenshot: withShot }),
  args: ['x', 'y'],
  run: async (a) => {
    await client().doubleTap(a.x, a.y)
    return after(`Double-tapped ${a.x},${a.y}`, 0.4, a.screenshot)
  },
  toolResult: doneResult,
})

export const longPress = createAction({
  name: 'longPress',
  description: 'Touch and hold at a point.',
  input: z.object({ x, y, seconds: z.coerce.number().min(0.1).max(10).describe('Hold duration').default(1), screenshot: withShot }),
  args: ['x', 'y'],
  run: async (a) => {
    await client().longPress(a.x, a.y, a.seconds)
    return after(`Long-pressed ${a.x},${a.y}`, 0.4, a.screenshot)
  },
  toolResult: doneResult,
})

export const swipe = createAction({
  name: 'swipe',
  description: 'Drag from one point to another (scroll, swipe, pull to refresh). Short duration = flick.',
  input: z.object({
    fromX: z.coerce.number().describe('Start x in points'),
    fromY: z.coerce.number().describe('Start y in points'),
    toX: z.coerce.number().describe('End x in points'),
    toY: z.coerce.number().describe('End y in points'),
    seconds: z.coerce.number().min(0.05).max(10).describe('Drag duration').default(0.3),
    screenshot: withShot,
  }),
  args: ['fromX', 'fromY', 'toX', 'toY'],
  run: async (a) => {
    await client().drag(a.fromX, a.fromY, a.toX, a.toY, a.seconds)
    return after(`Swiped ${a.fromX},${a.fromY} -> ${a.toX},${a.toY}`, 0.5, a.screenshot)
  },
  toolResult: doneResult,
})

export const typeText = createAction({
  name: 'type',
  description: 'Type into the focused field (tap the field first). "\\n" presses return.',
  input: z.object({ text: z.string().describe('Text to type'), screenshot: withShot }),
  args: ['text'],
  run: async (a) => {
    await client().type(a.text)
    return after(`Typed ${a.text.length} characters`, 0.2, a.screenshot)
  },
  toolResult: doneResult,
})

export const pressButton = createAction({
  name: 'pressButton',
  description: `Press a hardware button. home leaves the current app. ${ASK_FIRST}`,
  input: z.object({ button: z.enum(['home', 'volumeUp', 'volumeDown']).describe('home, volumeUp or volumeDown') }),
  args: ['button'],
  run: async (a) => {
    await client().pressButton(a.button)
    return after(`Pressed ${a.button}`, 0.4)
  },
  toolResult: doneResult,
})

export const waitForText = createAction({
  name: 'waitFor',
  description: 'Wait until an element matching text appears (or disappears with gone).',
  kind: 'query',
  input: z.object({
    text: z.string().describe('Text to wait for'),
    timeout: z.coerce.number().min(0.5).max(120).describe('Seconds').default(10),
    gone: z.boolean().describe('Wait for it to disappear instead').default(false),
  }),
  args: ['text'],
  run: async (a) => {
    const ms = await waitFor(a.text, a)
    return { done: `"${a.text}" ${a.gone ? 'gone' : 'present'} after ${(ms / 1000).toFixed(1)} s` }
  },
})

export const app = createAction({
  name: 'app',
  description: `Launch (fresh start), activate (bring to front) or terminate an app by bundle id, e.g. com.apple.Preferences. ${ASK_FIRST}`,
  input: z.object({
    action: z.enum(['launch', 'activate', 'terminate']).describe('launch, activate or terminate'),
    bundleId: z.string().describe('Bundle id'),
    screenshot: withShot,
  }),
  args: ['action', 'bundleId'],
  run: async (a) => {
    await client()[a.action](a.bundleId)
    return after(`${a.action} ${a.bundleId}`, 1, a.screenshot)
  },
  toolResult: doneResult,
})

const recordText = (r: RecordResult) =>
  [
    `Saved ${r.file} (${[r.size, r.seconds !== undefined ? `${r.seconds} s` : '', r.frames ? `${r.frames} frames` : ''].filter(Boolean).join(', ')})`,
    ...r.events.map((e) => `event ${(e.t * 1000).toFixed(0)} ms: ${e.action}${e.input ? ` ${JSON.stringify(e.input)}` : ''}`),
    'Measure it with Frames.',
  ].join('\n')

export const recordStartAction = createAction({
  name: 'recordStart',
  description: 'Start recording the phone screen to a .mov (USB only, 60 fps, full resolution). Actions taken until recordStop are logged with their time in the video.',
  input: z.object({
    name: z.string().optional().describe('File name (default: timestamp), saved under ~/.device-mcp/recordings'),
    maxSeconds: z.coerce.number().min(1).max(1800).describe('Stop automatically after this long').default(300),
  }),
  args: ['name'],
  run: async (a) => {
    const r = await recordStart(a)
    return { done: `recording ${r.device}`, file: r.file }
  },
})

export const recordStopAction = createAction({
  name: 'recordStop',
  description: 'Stop the recording and save it. Returns the file, its length and the actions taken while recording (seconds into the video).',
  input: z.object({}),
  run: () => recordStop(),
  toolResult: (r) => ({ content: [{ type: 'text', text: recordText(r) }] }),
})

export const record = createAction({
  name: 'record',
  description: 'Record a transition: start recording, wait `before`, tap (tapText or x/y, or nothing), keep recording for `after` seconds, stop. Then measure it with frames.',
  input: z.object({
    tapText: z.string().optional().describe('Tap the element matching this text'),
    x: z.coerce.number().optional().describe('Or tap at x (points)'),
    y: z.coerce.number().optional().describe('and y (points)'),
    before: z.coerce.number().min(0).max(10).describe('Seconds recorded before the tap').default(0.5),
    after: z.coerce.number().min(0.2).max(60).describe('Seconds recorded after the tap').default(2),
    name: z.string().optional().describe('File name (default: timestamp)'),
  }),
  run: async (a) => {
    await recordStart({ name: a.name, maxSeconds: a.before + a.after + 30 })
    try {
      await new Promise((r) => setTimeout(r, a.before * 1000))
      if (a.tapText) {
        const at = Date.now()
        const hit = await tapText(a.tapText)
        markEvent('tapText', { text: a.tapText, element: hit.element, x: hit.x, y: hit.y }, at)
      } else if (a.x !== undefined && a.y !== undefined) {
        markEvent('tap', { x: a.x, y: a.y })
        await client().tap(a.x, a.y)
      }
      await new Promise((r) => setTimeout(r, a.after * 1000))
    } catch (err) {
      await recordStop().catch(() => undefined)
      throw err
    }
    return recordStop()
  },
  toolResult: (r) => ({ content: [{ type: 'text', text: recordText(r) }] }),
})

export const framesAction = createAction({
  name: 'frames',
  description:
    'Measure a recording frame by frame (needs ffmpeg): per-frame change and the box that changed (points), motion segments with duration and dropped frames, logged actions, and optionally a contact sheet image.',
  kind: 'query',
  input: z.object({
    file: z.string().describe('The .mov from record or recordStop'),
    from: z.coerce.number().min(0).optional().describe('Start at this second'),
    to: z.coerce.number().min(0).optional().describe('End at this second'),
    crop: z.string().optional().describe('Only look at "x,y,width,height" in points, e.g. the nav bar "0,0,390,120"'),
    threshold: z.coerce.number().min(0).describe('Mean change (0-255) that counts as motion').default(0.5),
    limit: z.coerce.number().int().min(1).max(2000).describe('Most frame rows to list').default(200),
    sheet: z.coerce.number().int().min(0).max(36).describe('Contact sheet of this many frames (0 = none), of the first motion unless from/to').default(0),
  }),
  args: ['file'],
  run: (a) => frames(a.file, a),
  toolResult: (r: FramesResult) => {
    const content: ToolResult['content'] = [{ type: 'text', text: framesText(r) }]
    if (r.sheet) content.push({ type: 'image', data: readFileSync(r.sheet.file).toString('base64'), mimeType: 'image/png' })
    return { content }
  },
})

/** Device errors (runner down, element missing) are the caller's to act on: surface the message instead of a bare 500. */
function legible<A extends Action>(action: A): A {
  const run = action.run as (input: unknown, context: unknown) => Promise<unknown>
  const recorded = action.kind !== 'query' && !action.name.startsWith('record')
  const wrapped = async (input: unknown, context: unknown) => {
    try {
      if (recorded) markEvent(action.name, input)
      return await run(input, context)
    } catch (err) {
      if (err instanceof SilkweaveError || !(err instanceof Error)) throw err
      throw new SilkweaveError(err.message, 'device_error', 409)
    }
  }
  return { ...action, run: wrapped }
}

export const deviceActions = [
  status,
  startRunner,
  stopRunner,
  takeScreenshot,
  uiTree,
  tap,
  tapTextAction,
  doubleTap,
  longPress,
  swipe,
  typeText,
  pressButton,
  waitForText,
  app,
  recordStartAction,
  recordStopAction,
  record,
  framesAction,
].map(legible)

export const devices = createAction({
  name: 'devices',
  description: 'Paired iOS devices.',
  kind: 'query',
  input: z.object({}),
  run: async () => ({ devices: await listDevices() }),
})

export const updateWda = createAction({
  name: 'update',
  description: 'Pin the latest WebDriverAgent release (wda/lock.json in a checkout, ~/.device-mcp/lock.json otherwise).',
  input: z.object({}),
  run: async () => {
    const r = await update()
    return { done: r.from === r.to.tag ? `already on ${r.to.tag}` : `${r.from ?? 'none'} -> ${r.to.tag}, run \`device-mcp build\``, file: r.file }
  },
})

export const buildWda = createAction({
  name: 'build',
  description: 'Fetch the pinned WebDriverAgent release, apply wda/overlay + wda/patches, build and sign.',
  input: z.object({}),
  run: async () => {
    const r = await build()
    return { done: `built ${r.tag} in ${r.seconds} s`, app: r.app }
  },
})
