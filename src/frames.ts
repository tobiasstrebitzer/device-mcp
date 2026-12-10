import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { must } from './exec.ts'
import { probeVideo, readSidecar, type RecordEvent } from './recorder.ts'

// Frame-by-frame analysis of a recording with ffmpeg: per-frame change against the previous frame and the box that
// changed, in points, plus motion segments (when something moved, for how long, frames dropped) and a contact sheet.
// Recordings have a variable frame rate: while the screen is still no frames arrive, so dt is the real frame gap.

export type Box = [x0: number, y0: number, x1: number, y1: number]
export type FrameRow = { frame: number; t: number; dt: number; change: number; box?: Box }
export type Segment = { start: number; end: number; ms: number; frames: number; longestGap: number; dropped: number }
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
        const row: Omit<FrameRow, 't' | 'dt'> = { frame: stats.length, change: Math.round((sum / size) * 100) / 100 }
        if (x1 >= 0) row.box = [origin.x + x0 * cell, origin.y + y0 * cell, origin.x + (x1 + 1) * cell, origin.y + (y1 + 1) * cell]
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

function segmentsOf(rows: FrameRow[], threshold: number): Segment[] {
  const segments: Segment[] = []
  let current: FrameRow[] = []
  const flush = () => {
    if (!current.length) return
    const first = current[0]!
    const last = current[current.length - 1]!
    // The first frame's dt includes the still time before the motion, so gaps count from the second frame on.
    const gaps = current.slice(1).map((r) => r.dt)
    const longestGap = gaps.length ? Math.max(...gaps) : 0
    const dropped = gaps.reduce((n, dt) => n + Math.max(0, Math.round(dt / FRAME_MS) - 1), 0)
    segments.push({ start: first.t, end: last.t, ms: Math.round((last.t - first.t) * 10) / 10, frames: current.length, longestGap, dropped })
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

async function contactSheet(file: string, picks: FrameRow[], cell: { w: number; scale: number }, out: string) {
  const cols = Math.min(picks.length, 6)
  const rows = Math.ceil(picks.length / cols)
  const select = picks.map((p) => `eq(n\\,${p.frame})`).join('+')
  const width = Math.round(cell.w / 2) * 2
  await must('ffmpeg', [
    '-v', 'error', '-y', '-i', file,
    '-vf', `select='${select}',scale=${width}:-2:flags=area,tile=${cols}x${rows}:padding=6:margin=6:color=white`,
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
  const segments = segmentsOf(window, threshold)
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
    const cols = Math.min(wanted, 6)
    const count = Math.min(span.length, cols * Math.ceil(wanted / cols))
    const picks = Array.from({ length: count }, (_, i) => span[Math.round((i * (span.length - 1)) / Math.max(1, count - 1))]!)
      .filter((p, i, arr) => arr.indexOf(p) === i)
    const out = file.replace(/\.mov$/, `-sheet.png`)
    await contactSheet(file, picks, { w: widthPt / 2, scale }, out)
    result.sheet = { file: out, frames: picks.map((p) => ({ frame: p.frame, t: p.t })) }
  }
  return result
}

const fmtBox = (b?: Box) => (b ? `${b[0]},${b[1]} -> ${b[2]},${b[3]}` : '')

/** Compact text for agents: summary, events, motion segments, then the moving frames. */
export function framesText(r: FramesResult): string {
  const lines = [`${r.file}`, `${r.video}, ${r.seconds} s, ${r.frames} frames (avg ${r.fps} fps, variable: no frames while still)`]
  for (const e of r.events) lines.push(`event ${(e.t * 1000).toFixed(0)} ms: ${e.action}${e.input ? ` ${JSON.stringify(e.input)}` : ''}`)
  if (!r.segments.length) lines.push('no motion above the threshold')
  for (const s of r.segments) {
    lines.push(`motion ${s.start.toFixed(0)}-${s.end.toFixed(0)} ms (${s.ms.toFixed(0)} ms, ${s.frames} frames, longest gap ${s.longestGap.toFixed(1)} ms, ~${s.dropped} dropped at 60 fps)`)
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
