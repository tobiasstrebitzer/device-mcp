#!/usr/bin/env node
import { timingSafeEqual } from 'node:crypto'
import type { AuthConfig } from '@silkweave/auth'
import { cli } from '@silkweave/cli'
import { createAction, silkweave } from '@silkweave/core'
import { fastify } from '@silkweave/fastify'
import { stdio } from '@silkweave/mcp'
import { http } from '@silkweave/mcp/server'
import { z } from 'zod'
import { buildWda, deviceActions, devices, updateWda } from './actions.ts'
import { paths, readJson, repoDir, serverToken } from './config.ts'
import { doctorAction, setupAction } from './setup.ts'
import { forward } from './usbmux.ts'

const { version } = readJson<{ version: string }>(`${repoDir}/package.json`)
const info = { name: 'device-mcp', version, description: 'Drive a physical iPhone through WebDriverAgent' }

// Sent to MCP clients on connect (Claude Code puts it in the system prompt)
const instructions = `Drives a real iPhone over WebDriverAgent. The phone belongs to a person who may be using it.
- Ask before you launch, activate or terminate an app, press home or call Start, unless they already said yes for this task. Never launch the runner app (it kills WebDriverAgent).
- Call Status first: it says whether the runner is up, the screen size and the frontmost app. If it is down or "not authorized", ask the person to unlock the phone and allow Start.
- Find targets with Tree, then prefer TapText over coordinates. Coordinates are points; a Screenshot at scale 1 (the default) is one pixel per point, so pixel positions are tap positions. Use scale 2 or 3 only to read small text.
- Tree, TapText and WaitFor read the whole accessibility tree, which can take many seconds on long or still-loading lists (food delivery, shopping, feeds). There, use Screenshot and Tap with coordinates. The runner handles one request at a time: wait for each call to finish before sending the next.
- Actions report the frontmost app; pass screenshot: true to see the result instead of taking a separate Screenshot.
- To measure a transition (USB only): Record around one tap, or RecordStart / actions / RecordStop, then Frames for per-frame timing, motion segments, dropped frames and a contact sheet.`

function bearer(): AuthConfig {
  const expected = Buffer.from(serverToken())
  return {
    verifyToken: async (token) => {
      const given = Buffer.from(token)
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
      return { token, clientId: 'device-mcp' }
    },
  }
}

const serve = createAction({
  name: 'serve',
  description: `Serve the device tools over HTTP: MCP at http://HOST:PORT/mcp and a REST API (docs at /) on API_PORT. Both need "Authorization: Bearer <token>", token in ${paths.config}.`,
  input: z.object({
    host: z.string().describe('Bind address; 0.0.0.0 to accept other machines').default('127.0.0.1'),
    port: z.coerce.number().int().describe('MCP port').default(8787),
    apiPort: z.coerce.number().int().describe('REST API port').default(8788),
  }),
  run: async ({ host, port, apiPort }) => {
    const auth = bearer()
    await silkweave({ ...info, instructions })
      .adapter(http({ host, port, auth, legacy: true }))
      .adapter(fastify({ host, port: apiPort, auth }))
      .actions(deviceActions)
      .start()
    return { mcp: `http://${host}:${port}/mcp`, api: `http://${host}:${apiPort}/`, token: `"token" in ${paths.config}` }
  },
})

if (process.argv[2] === '__forward') {
  // Background USB port forward started by `start` (replaces iproxy)
  await forward(Number(process.argv[3]), process.argv[4]!)
} else if (process.argv[2] === 'mcp') {
  // stdout carries the protocol, so this bypasses the CLI adapter (it prints a banner)
  await silkweave({ ...info, instructions }).adapter(stdio({ legacy: true })).actions(deviceActions).start()
} else {
  await silkweave({ ...info, description: `${info.description}. \`device-mcp mcp\` serves MCP over stdio. State: ${paths.config}` })
    .adapter(cli())
    .actions([setupAction, doctorAction, ...deviceActions, devices, updateWda, buildWda, serve])
    .start()
}
