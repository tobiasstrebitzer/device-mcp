import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { loadConfig, resolveDevice } from './config.ts'
import { client, frontmost, resetClient, screen, screenshot, tapText, tree, waitFor } from './device.ts'
import { UNAUTHORIZED_HINT } from './client.ts'
import { running, start, stop } from './runner.ts'

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
type Result = { content: Content[]; isError?: boolean }

const text = (t: string): Result => ({ content: [{ type: 'text', text: t }] })

function wrap<A>(fn: (args: A) => Promise<Result>) {
  return async (args: A): Promise<Result> => {
    try {
      return await fn(args)
    } catch (err) {
      return { content: [{ type: 'text', text: (err as Error).message }], isError: true }
    }
  }
}

async function after(action: string, settle = 0.4, shot = false): Promise<Result> {
  if (settle > 0) await new Promise((r) => setTimeout(r, settle * 1000))
  const result = text(`${action}. Frontmost app: ${await frontmost()}`)
  if (shot) {
    const s = await screenshot()
    result.content.push({ type: 'image', data: s.data.toString('base64'), mimeType: s.mime })
  }
  return result
}

const point = { x: z.number().describe('x in points'), y: z.number().describe('y in points') }
const showShot = z.boolean().optional().describe('Return a screenshot after the action (default false)')

export async function serve() {
  const server = new McpServer(
    { name: 'device-mcp', version: '0.1.0' },
    {
      instructions:
        'Controls a physical iPhone through WebDriverAgent. Coordinates are in points; a screenshot at scale 1 maps pixel = point. ' +
        'Prefer ui_tree + tap_text over guessing coordinates. The phone belongs to a person: before launching or switching apps, ' +
        'or starting the runner, ask them unless they already said yes for this task. Every action reports the frontmost app.',
    },
  )

  server.registerTool(
    'device_status',
    { description: 'Device, runner state, screen size and frontmost app.' },
    wrap(async () => {
      const config = loadConfig()
      const device = await resolveDevice(config).catch((e: Error) => e.message)
      const up = await client().ready()
      const authorized = up && (await client().authorized())
      const lines = [`device: ${typeof device === 'string' ? device : `${device.name} (iOS ${device.os}, ${device.udid}, ${device.transport})`}`]
      lines.push(`runner: ${up ? (authorized ? 'up' : `up but not authorized, ${UNAUTHORIZED_HINT}`) : running() ? 'starting' : 'stopped'} at ${client().base}`)
      if (authorized) {
        const s = await screen()
        lines.push(`screen: ${s.width}x${s.height} pt @${s.scale}x`, `frontmost: ${await frontmost()}`)
      }
      return text(lines.join('\n'))
    }),
  )

  server.registerTool(
    'device_start',
    { description: 'Start WebDriverAgent on the phone (briefly shows the runner app). Ask the person first.' },
    wrap(async () => {
      const r = await start()
      resetClient()
      return text(r.reused ? `Already running on ${r.url}` : `Started on ${r.device}, ${r.url}`)
    }),
  )

  server.registerTool(
    'device_stop',
    { description: 'Stop WebDriverAgent and the port forward.' },
    wrap(async () => {
      const stopped = await stop()
      resetClient()
      return text(stopped ? 'Stopped' : 'Was not running')
    }),
  )

  server.registerTool(
    'screenshot',
    {
      description: 'Screenshot of the phone. scale 1 (default) = one pixel per point, cheapest; 2 or 3 for small text.',
      inputSchema: {
        scale: z.number().min(0.5).max(3).optional(),
        format: z.enum(['jpeg', 'png']).optional(),
        quality: z.number().min(10).max(100).optional().describe('JPEG quality, default 70'),
      },
    },
    wrap(async (args: { scale?: number; format?: 'jpeg' | 'png'; quality?: number }) => {
      const s = await screenshot(args)
      return {
        content: [
          { type: 'image', data: s.data.toString('base64'), mimeType: s.mime },
          { type: 'text', text: `${s.width}x${s.height} px, ${s.scale} px per point${s.scale === 1 ? '' : ` (divide by ${s.scale} for taps)`}. Saved ${s.file}` },
        ],
      }
    }),
  )

  server.registerTool(
    'ui_tree',
    {
      description: 'Compact accessibility tree of the frontmost app: type, "label | name | value", @center x,y (tap target) and size, in points.',
      inputSchema: { all: z.boolean().optional().describe('Include unlabeled containers and off-screen elements') },
    },
    wrap(async (args: { all?: boolean }) => text((await tree(args)) || '(empty tree)')),
  )

  server.registerTool(
    'tap',
    { description: 'Tap at a point.', inputSchema: { ...point, screenshot: showShot } },
    wrap(async (a: { x: number; y: number; screenshot?: boolean }) => {
      await client().tap(a.x, a.y)
      return after(`Tapped ${a.x},${a.y}`, 0.4, a.screenshot)
    }),
  )

  server.registerTool(
    'tap_text',
    {
      description: 'Tap the element whose label, name or value matches text (exact matches first, then substring; smallest element wins).',
      inputSchema: {
        text: z.string(),
        exact: z.boolean().optional(),
        type: z.string().optional().describe('Element type filter, e.g. Button, TextField, StaticText'),
        index: z.number().int().min(0).optional().describe('Pick the n-th match (0-based)'),
        screenshot: showShot,
      },
    },
    wrap(async (a: { text: string; exact?: boolean; type?: string; index?: number; screenshot?: boolean }) => {
      const r = await tapText(a.text, a)
      return after(`Tapped ${r.element} at ${r.x},${r.y}`, 0.4, a.screenshot)
    }),
  )

  server.registerTool(
    'double_tap',
    { description: 'Double-tap at a point.', inputSchema: { ...point, screenshot: showShot } },
    wrap(async (a: { x: number; y: number; screenshot?: boolean }) => {
      await client().doubleTap(a.x, a.y)
      return after(`Double-tapped ${a.x},${a.y}`, 0.4, a.screenshot)
    }),
  )

  server.registerTool(
    'long_press',
    {
      description: 'Touch and hold at a point.',
      inputSchema: { ...point, seconds: z.number().min(0.1).max(10).optional().describe('default 1'), screenshot: showShot },
    },
    wrap(async (a: { x: number; y: number; seconds?: number; screenshot?: boolean }) => {
      await client().longPress(a.x, a.y, a.seconds ?? 1)
      return after(`Long-pressed ${a.x},${a.y}`, 0.4, a.screenshot)
    }),
  )

  server.registerTool(
    'swipe',
    {
      description: 'Drag from one point to another (scroll, swipe, pull to refresh). Short duration = flick.',
      inputSchema: {
        fromX: z.number(),
        fromY: z.number(),
        toX: z.number(),
        toY: z.number(),
        seconds: z.number().min(0.05).max(10).optional().describe('default 0.3'),
        screenshot: showShot,
      },
    },
    wrap(async (a: { fromX: number; fromY: number; toX: number; toY: number; seconds?: number; screenshot?: boolean }) => {
      await client().drag(a.fromX, a.fromY, a.toX, a.toY, a.seconds ?? 0.3)
      return after(`Swiped ${a.fromX},${a.fromY} -> ${a.toX},${a.toY}`, 0.5, a.screenshot)
    }),
  )

  server.registerTool(
    'type_text',
    { description: 'Type into the focused field (tap the field first). "\\n" presses return.', inputSchema: { text: z.string(), screenshot: showShot } },
    wrap(async (a: { text: string; screenshot?: boolean }) => {
      await client().type(a.text)
      return after(`Typed ${a.text.length} characters`, 0.2, a.screenshot)
    }),
  )

  server.registerTool(
    'press_button',
    { description: 'Press a hardware button. home leaves the current app: ask first.', inputSchema: { name: z.enum(['home', 'volumeUp', 'volumeDown']) } },
    wrap(async (a: { name: 'home' | 'volumeUp' | 'volumeDown' }) => {
      await client().pressButton(a.name)
      return after(`Pressed ${a.name}`)
    }),
  )

  server.registerTool(
    'wait_for_text',
    {
      description: 'Wait until an element matching text appears (or disappears with gone: true).',
      inputSchema: { text: z.string(), timeout: z.number().min(0.5).max(120).optional().describe('seconds, default 10'), gone: z.boolean().optional() },
    },
    wrap(async (a: { text: string; timeout?: number; gone?: boolean }) => {
      const ms = await waitFor(a.text, a)
      return text(`"${a.text}" ${a.gone ? 'gone' : 'present'} after ${(ms / 1000).toFixed(1)} s`)
    }),
  )

  server.registerTool(
    'app',
    {
      description: 'Launch (fresh start), activate (bring to front) or terminate an app by bundle id. Brings an app to the front: ask the person first.',
      inputSchema: { action: z.enum(['launch', 'activate', 'terminate']), bundleId: z.string(), screenshot: showShot },
    },
    wrap(async (a: { action: 'launch' | 'activate' | 'terminate'; bundleId: string; screenshot?: boolean }) => {
      await client()[a.action](a.bundleId)
      return after(`${a.action} ${a.bundleId}`, 1, a.screenshot)
    }),
  )

  await server.connect(new StdioServerTransport())
}
