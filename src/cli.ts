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

const { version } = readJson<{ version: string }>(`${repoDir}/package.json`)
const info = { name: 'device-mcp', version, description: 'Drive a physical iPhone through WebDriverAgent' }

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
    await silkweave(info)
      .adapter(http({ host, port, auth, legacy: true }))
      .adapter(fastify({ host, port: apiPort, auth }))
      .actions(deviceActions)
      .start()
    return { mcp: `http://${host}:${port}/mcp`, api: `http://${host}:${apiPort}/`, token: `"token" in ${paths.config}` }
  },
})

if (process.argv[2] === 'mcp') {
  // stdout carries the protocol, so this bypasses the CLI adapter (it prints a banner)
  await silkweave(info).adapter(stdio({ legacy: true })).actions(deviceActions).start()
} else {
  await silkweave({ ...info, description: `${info.description}. \`device-mcp mcp\` serves MCP over stdio. State: ${paths.config}` })
    .adapter(cli())
    .actions([...deviceActions, devices, updateWda, buildWda, serve])
    .start()
}
