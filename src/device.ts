import { loadConfig } from './config.ts'
import { wdaUrl } from './runner.ts'
import { WdaClient } from './client.ts'
import { processShot, type ShotOptions } from './image.ts'
import { center, describe, elements, find, type Element } from './tree.ts'

let shared: WdaClient | undefined
let screenCache: { width: number; height: number; scale: number } | undefined

export function client(): WdaClient {
  shared ??= new WdaClient(wdaUrl(loadConfig().port))
  return shared
}

export function resetClient() {
  shared = undefined
  screenCache = undefined
}

export async function screen() {
  screenCache ??= await client().screen()
  return screenCache
}

export async function screenshot(opts: ShotOptions = {}) {
  const [png, size] = await Promise.all([client().screenshotPng(), screen()])
  return processShot(png, size, opts)
}

export async function tree(opts: { all?: boolean } = {}): Promise<string> {
  return describe(elements(await client().source(), opts))
}

export async function locate(text: string, opts: { exact?: boolean; type?: string; index?: number } = {}): Promise<Element> {
  const list = elements(await client().source())
  const hits = find(list, text, opts)
  const hit = hits[opts.index ?? 0]
  if (!hit) {
    const near = list.filter((e) => e.text).slice(0, 40).map((e) => `${e.type} "${e.text}"`).join(', ')
    throw new Error(`No element matching "${text}"${opts.type ? ` of type ${opts.type}` : ''}. Visible: ${near || 'none'}`)
  }
  return hit
}

export async function tapText(text: string, opts: { exact?: boolean; type?: string; index?: number } = {}) {
  const hit = await locate(text, opts)
  const { x, y } = center(hit)
  const element = `${hit.type} "${hit.text}"`
  await client().tap(x, y, element)
  return { x, y, element }
}

export async function waitFor(text: string, opts: { timeout?: number; gone?: boolean } = {}): Promise<number> {
  const started = Date.now()
  const deadline = started + (opts.timeout ?? 10) * 1000
  for (;;) {
    const present = find(elements(await client().source()), text).length > 0
    if (present !== !!opts.gone) return Date.now() - started
    if (Date.now() > deadline) throw new Error(`"${text}" ${opts.gone ? 'still present' : 'did not appear'} after ${opts.timeout ?? 10} s`)
    await new Promise((r) => setTimeout(r, 300))
  }
}

export async function frontmost(): Promise<string> {
  const app = await client().activeApp().catch(() => undefined)
  return app ? app.bundleId : 'unknown'
}
