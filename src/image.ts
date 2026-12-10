import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, paths } from './config.ts'
import { must } from './exec.ts'

export type ShotOptions = { name?: string; scale?: number; format?: 'jpeg' | 'png'; quality?: number }

export type Shot = { file: string; data: Buffer; mime: string; width: number; height: number; scale: number }

export async function processShot(png: Buffer, points: { width: number; height: number }, opts: ShotOptions = {}): Promise<Shot> {
  ensureDir(paths.shots)
  const scale = opts.scale ?? 1
  const format = opts.format ?? 'jpeg'
  const name = opts.name ?? new Date().toISOString().replace(/[:.]/g, '-')
  const raw = join(paths.shots, `${name}.raw.png`)
  const file = join(paths.shots, `${name}.${format === 'jpeg' ? 'jpg' : 'png'}`)
  writeFileSync(raw, png)
  const width = Math.round(points.width * scale)
  const height = Math.round(points.height * scale)
  const args = ['-z', String(height), String(width), '-s', 'format', format]
  if (format === 'jpeg') args.push('-s', 'formatOptions', String(opts.quality ?? 70))
  await must('sips', [...args, raw, '--out', file])
  await must('rm', [raw])
  return { file, data: readFileSync(file), mime: format === 'jpeg' ? 'image/jpeg' : 'image/png', width, height, scale }
}
