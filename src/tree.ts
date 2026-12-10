import type { Rect, SourceNode } from './client.ts'

export type Element = { type: string; text: string; rect: Rect; enabled: boolean; depth: number }

const containers = new Set(['Other', 'Group', 'ScrollView', 'Table', 'CollectionView', 'Cell', 'Window', 'Application'])

function flag(v: boolean | string | undefined, fallback: boolean): boolean {
  if (v === undefined) return fallback
  return v === true || v === '1' || v === 'true'
}

function clean(type: string): string {
  return type.replace(/^XCUIElementType/, '')
}

function textOf(node: SourceNode): string {
  const parts = [node.label, node.name, node.value].filter((s): s is string => !!s && s.trim() !== '')
  return [...new Set(parts.map((s) => s.trim()))].join(' | ')
}

function onScreen(r: Rect, screen: Rect): boolean {
  return r.width > 0 && r.height > 0 && r.x < screen.width && r.y < screen.height && r.x + r.width > 0 && r.y + r.height > 0
}

export function elements(root: SourceNode, opts: { all?: boolean } = {}): Element[] {
  const out: Element[] = []
  const screen = root.rect
  const walk = (node: SourceNode, depth: number) => {
    const type = clean(node.type)
    const text = textOf(node)
    const visible = flag(node.isVisible, true) && onScreen(node.rect, screen)
    const keep = opts.all || (visible && (text !== '' || !containers.has(type)) && type !== 'Application')
    if (keep) out.push({ type, text, rect: node.rect, enabled: flag(node.isEnabled, true), depth })
    for (const child of node.children ?? []) walk(child, keep ? depth + 1 : depth)
  }
  walk(root, 0)
  return out
}

export function describe(list: Element[]): string {
  return list
    .map((e) => {
      const { x, y, width, height } = e.rect
      const center = `${Math.round(x + width / 2)},${Math.round(y + height / 2)}`
      const text = e.text ? ` "${e.text.replace(/\s+/g, ' ').slice(0, 120)}"` : ''
      return `${'  '.repeat(e.depth)}${e.type}${text} @${center} ${Math.round(width)}x${Math.round(height)}${e.enabled ? '' : ' disabled'}`
    })
    .join('\n')
}

export function find(list: Element[], query: string, opts: { exact?: boolean; type?: string } = {}): Element[] {
  const q = query.toLowerCase()
  const hits = list.filter((e) => {
    if (opts.type && e.type.toLowerCase() !== opts.type.toLowerCase()) return false
    const parts = e.text.toLowerCase().split(' | ')
    return opts.exact ? parts.includes(q) : parts.some((p) => p.includes(q))
  })
  const exact = hits.filter((e) => e.text.toLowerCase().split(' | ').includes(q))
  const ranked = exact.length ? exact : hits
  return ranked.sort((a, b) => a.rect.width * a.rect.height - b.rect.width * b.rect.height)
}

export function center(e: Element): { x: number; y: number } {
  return { x: Math.round(e.rect.x + e.rect.width / 2), y: Math.round(e.rect.y + e.rect.height / 2) }
}
