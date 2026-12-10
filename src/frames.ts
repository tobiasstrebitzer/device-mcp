import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { must } from './exec.ts'
import { eventText, probeVideo, readSidecar, type RecordEvent } from './recorder.ts'

// Frame-by-frame analysis of a recording with ffmpeg: per-frame change against the previous frame and the box that
// changed, in points, plus motion segments (when something moved, for how long, frames dropped) and a contact sheet.
// Recordings have a variable frame rate: while the screen is still no frames arrive, so dt is the real frame gap.

export type Box = [x0: number, y0: number, x1: number, y1: number]
export type FrameRow = { frame: number; t: number; dt: number; change: number; box?: Box; ink?: Box }
export type Segment = {
  start: number
  end: number
  ms: number
  frames: number
  longestGap: number
  dropped: number
  /** Content box (pixels unlike the background) in the frame before the motion and in its last frame */
  inkBefore?: Box
  inkAfter?: Box
  /** The latest logged action before the motion, and how long after it was sent / confirmed the motion began */
  after?: { action: string; sentMs: number; ackedMs?: number }
}
export type FramesResult = {
  file: string
  video: string
  seconds: number
  frames: number
  fps: number
  events: RecordEvent[]
  segments: Segment[]
  rows: FrameRow[]
  truncated: boolean
  sheet?: { file: string; frames: { frame: number; t: number }[] }
}

export type FramesOptions = {
  from?: number
  to?: number
  crop?: string
  threshold?: number
  limit?: number
  sheet?: number
}

const FRAME_MS = 1000 / 60
const PIXEL_DIFF = 16 // per-pixel difference that counts as changed for the box
const INK_DIFF = 40 // difference from the background (the most common shade) that counts as content

async function ffmpeg(): Promise<void> {
  await must('ffmpeg', ['-version']).catch(() => {
    throw new Error('Frames needs ffmpeg: `brew install ffmpeg`.')
  })
}

function parseCrop(crop: string | undefined, width: number, height: number) {
  if (!crop) return { x: 0, y: 0, w: width, h: height }
  const [x = 0, y = 0, w = 0, h = 0] = crop.split(/[ ,x]+/).map(Number)
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) throw new Error(`crop must be "x,y,width,height" in points, got "${crop}"`)
  return { x: Math.max(0, x), y: Math.max(0, y), w: Math.min(w, width - x), h: Math.min(h, height - y) }
}

/** Decode the (cropped) video at half-point resolution and diff consecutive frames. */
function analyse(file: string, vf: string, cols: number, rows: number, cell: number, origin: { x: number; y: number }) {
  return new Promise<{ pts: number[]; stats: Omit<FrameRow, 't' | 'dt'>[] }>((resolve, reject) => {
    const child = spawn('ffmpeg', ['-v', 'info', '-nostats', '-i', file, '-vf', vf, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])
    const size = cols * rows
    let pending: Buffer = Buffer.alloc(0)
    let prev: Buffer | undefined
    const stats: Omit<FrameRow, 't' | 'dt'>[] = []
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
      while (pending.length >= size) {
        const frame = Buffer.from(pending.subarray(0, size))
        pending = pending.subarray(size)
        let sum = 0
        let x0 = cols
        let y0 = rows
        let x1 = -1
        let y1 = -1
        if (prev) {
          for (let i = 0; i < size; i++) {
            const d = Math.abs(frame[i]! - prev[i]!)
            sum += d
            if (d > PIXEL_DIFF) {
              const x = i % cols
              const y = (i / cols) | 0
              if (x < x0) x0 = x
              if (x > x1) x1 = x
              if (y < y0) y0 = y
              if (y > y1) y1 = y
            }
          }
        }
        const toPt = (a: number, b: number, c: number, d: number): Box => [origin.x + a * cell, origin.y + b * cell, origin.x + (c + 1) * cell, origin.y + (d + 1) * cell]
        const row: Omit<FrameRow, 't' | 'dt'> = { frame: stats.length, change: Math.round((sum / size) * 100) / 100 }
        if (x1 >= 0) row.box = toPt(x0, y0, x1, y1)
        // Ink: everything that differs clearly from the background shade
        const hist = new Uint32Array(256)
        for (let i = 0; i < size; i++) hist[frame[i]!]!++
        let bg = 0
        for (let v = 1; v < 256; v++) if (hist[v]! > hist[bg]!) bg = v
        let ix0 = cols
        let iy0 = rows
        let ix1 = -1
        let iy1 = -1
        for (let i = 0; i < size; i++) {
          if (Math.abs(frame[i]! - bg) > INK_DIFF) {
            const x = i % cols
            const y = (i / cols) | 0
            if (x < ix0) ix0 = x
            if (x > ix1) ix1 = x
            if (y < iy0) iy0 = y
            if (y > iy1) iy1 = y
          }
        }
        if (ix1 >= 0) row.ink = toPt(ix0, iy0, ix1, iy1)
        stats.push(row)
        prev = frame
      }
    })
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg failed (${code}): ${stderr.trim().split('\n').slice(-3).join(' ')}`))
      const pts = [...stderr.matchAll(/pts_time:\s*(-?[0-9.]+)/g)].map((m) => Number(m[1]))
      resolve({ pts, stats })
    })
  })
}

function segmentsOf(rows: FrameRow[], all: FrameRow[], threshold: number, events: RecordEvent[]): Segment[] {
  const segments: Segment[] = []
  let current: FrameRow[] = []
  const flush = () => {
    if (!current.length) return
    const first = current[0]!
    const last = current[current.length - 1]!
    const before = all[first.frame - 1]
    const event = events.filter((e) => e.t * 1000 <= first.t).pop()
    // The first frame's dt includes the still time before the motion, so gaps count from the second frame on.
    const gaps = current.slice(1).map((r) => r.dt)
    const longestGap = gaps.length ? Math.max(...gaps) : 0
    const dropped = gaps.reduce((n, dt) => n + Math.max(0, Math.round(dt / FRAME_MS) - 1), 0)
    const segment: Segment = { start: first.t, end: last.t, ms: Math.round((last.t - first.t) * 10) / 10, frames: current.length, longestGap, dropped }
    if (before?.ink) segment.inkBefore = before.ink
    if (last.ink) segment.inkAfter = last.ink
    if (event) {
      segment.after = { action: event.action, sentMs: Math.round(first.t - event.t * 1000) }
      if (event.done !== undefined) segment.after.ackedMs = Math.round(first.t - event.done * 1000)
    }
    segments.push(segment)
    current = []
  }
  for (const row of rows) {
    if (row.change >= threshold) {
      const last = current[current.length - 1]
      // VFR: a still stretch with no frames shows up as one long dt, which splits segments too
      if (last && row.t - last.t > 100) flush()
      current.push(row)
    } else flush()
  }
  flush()
  return segments
}

type Crop = { x: number; y: number; w: number; h: number }

/** Columns for a roughly square sheet: one column of wide strips (a nav bar), several of full screens. */
function sheetColumns(count: number, crop: Crop): number {
  return Math.min(6, Math.max(1, Math.round(Math.sqrt((count * crop.h) / crop.w))))
}

async function contactSheet(file: string, picks: FrameRow[], cols: number, crop: Crop, scale: number, out: string) {
  const rows = Math.ceil(picks.length / cols)
  const select = picks.map((p) => `eq(n\\,${p.frame})`).join('+')
  // Cells up to about 420 px on the long side, at most 2 px per point: small crops stay readable
  const perPoint = Math.min(2, 420 / Math.max(crop.w, crop.h))
  const width = Math.max(2, Math.round((crop.w * perPoint) / 2) * 2)
  const cropPx = `crop=${Math.round(crop.w * scale)}:${Math.round(crop.h * scale)}:${Math.round(crop.x * scale)}:${Math.round(crop.y * scale)}`
  await must('ffmpeg', [
    '-v', 'error', '-y', '-i', file,
    '-vf', `select='${select}',${cropPx},scale=${width}:-2:flags=area,tile=${cols}x${rows}:padding=6:margin=6:color=white`,
    '-fps_mode', 'passthrough', '-frames:v', '1', out,
  ])
}

export async function frames(file: string, opts: FramesOptions = {}): Promise<FramesResult> {
  if (!existsSync(file)) throw new Error(`No such recording: ${file}`)
  await ffmpeg()
  const probe = await probeVideo(file)
  const sidecar = readSidecar(file)
  const scale = sidecar?.scale ?? (probe.width <= 828 ? 2 : 3)
  const widthPt = Math.round(probe.width / scale)
  const heightPt = Math.round(probe.height / scale)
  const crop = parseCrop(opts.crop, widthPt, heightPt)
  const cell = 2 // analyse at half-point resolution: plenty for motion, 18x fewer pixels than the video
  const cols = Math.max(1, Math.floor(crop.w / cell))
  const rowsPx = Math.max(1, Math.floor(crop.h / cell))
  const vf = [
    `crop=${Math.round(crop.w * scale)}:${Math.round(crop.h * scale)}:${Math.round(crop.x * scale)}:${Math.round(crop.y * scale)}`,
    `scale=${cols}:${rowsPx}:flags=area`,
    'format=gray',
    'showinfo',
  ].join(',')
  const { pts, stats } = await analyse(file, vf, cols, rowsPx, cell, crop)
  const t0 = pts[0] ?? 0
  const all: FrameRow[] = stats.map((s, i) => {
    const t = Math.round(((pts[i] ?? 0) - t0) * 10000) / 10
    const prevT = i > 0 ? Math.round(((pts[i - 1] ?? 0) - t0) * 10000) / 10 : t
    return { ...s, t, dt: Math.round((t - prevT) * 10) / 10 }
  })
  const fromMs = (opts.from ?? 0) * 1000
  const toMs = opts.to !== undefined ? opts.to * 1000 : Infinity
  const window = all.filter((r) => r.t >= fromMs && r.t <= toMs)
  const threshold = opts.threshold ?? 0.5
  const segments = segmentsOf(window, all, threshold, sidecar?.events ?? [])
  const moving = window.filter((r) => r.change >= threshold)
  const limit = opts.limit ?? 200
  const duration = all.length ? all[all.length - 1]!.t / 1000 : 0
  const result: FramesResult = {
    file,
    video: `${probe.width}x${probe.height} @${scale}x (${widthPt}x${heightPt} pt)${opts.crop ? `, crop ${crop.x},${crop.y},${crop.w},${crop.h} pt` : ''}`,
    seconds: Math.round(duration * 1000) / 1000,
    frames: all.length,
    fps: duration > 0 ? Math.round(((all.length - 1) / duration) * 10) / 10 : 0,
    events: sidecar?.events ?? [],
    segments,
    rows: moving.slice(0, limit),
    truncated: moving.length > limit,
  }
  if (opts.sheet && opts.sheet > 0 && window.length) {
    // Default span: the first motion segment with a few frames either side, else the whole window
    const seg = opts.from === undefined && opts.to === undefined ? segments[0] : undefined
    const span = seg
      ? window.slice(Math.max(0, window.findIndex((r) => r.t === seg.start) - 2), window.findIndex((r) => r.t === seg.end) + 3)
      : window
    const wanted = Math.min(36, Math.max(2, Math.round(opts.sheet)))
    const cols = sheetColumns(wanted, crop)
    const count = Math.min(span.length, cols * Math.ceil(wanted / cols))
    const picks = Array.from({ length: count }, (_, i) => span[Math.round((i * (span.length - 1)) / Math.max(1, count - 1))]!)
      .filter((p, i, arr) => arr.indexOf(p) === i)
    const out = file.replace(/\.mov$/, `-sheet.png`)
    await contactSheet(file, picks, Math.min(cols, picks.length), crop, scale, out)
    result.sheet = { file: out, frames: picks.map((p) => ({ frame: p.frame, t: p.t })) }
  }
  return result
}

const fmtBox = (b?: Box) => (b ? `${b[0]},${b[1]} -> ${b[2]},${b[3]}` : '')
const inkX = (b?: Box) => (b ? `${b[0]}..${b[2]}` : 'none')

/** Compact text for agents: summary, events, motion segments, then the moving frames. */
export function framesText(r: FramesResult): string {
  const lines = [`${r.file}`, `${r.video}, ${r.seconds} s, ${r.frames} frames (avg ${r.fps} fps, variable: no frames while still)`]
  for (const e of r.events) lines.push(eventText(e))
  if (!r.segments.length) lines.push('no motion above the threshold')
  for (const s of r.segments) {
    const after = s.after ? `, +${s.after.sentMs} ms after ${s.after.action} sent${s.after.ackedMs !== undefined ? ` (+${s.after.ackedMs} after confirmed)` : ''}` : ''
    const ink = s.inkBefore || s.inkAfter ? `; ink x ${inkX(s.inkBefore)} -> ${inkX(s.inkAfter)}` : ''
    lines.push(`motion ${s.start.toFixed(0)}-${s.end.toFixed(0)} ms (${s.ms.toFixed(0)} ms, ${s.frames} frames, longest gap ${s.longestGap.toFixed(1)} ms, ~${s.dropped} dropped at 60 fps${after})${ink}`)
  }
  if (r.sheet) lines.push(`sheet ${r.sheet.file}: frames ${r.sheet.frames.map((f) => `${f.frame}@${f.t.toFixed(0)}ms`).join(', ')}`)
  if (r.rows.length) {
    lines.push('', 'frame     t_ms    dt  change  changed box (pt)')
    for (const row of r.rows) {
      lines.push(`${String(row.frame).padStart(5)} ${row.t.toFixed(1).padStart(8)} ${row.dt.toFixed(1).padStart(5)} ${row.change.toFixed(2).padStart(7)}  ${fmtBox(row.box)}`)
    }
    if (r.truncated) lines.push(`... more frames: raise limit or narrow from/to`)
  }
  return lines.join('\n')
}
