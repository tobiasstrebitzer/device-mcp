# Device MCP

Drives a physical iPhone through WebDriverAgent (WDA): build pipeline, CLI and stdio MCP server. Read `README.md` first.

- TypeScript run directly by Node 24 (type stripping): no build step, imports use `.ts`, erasable syntax only.
- `src/wda.ts` builds WDA from the release pinned in `wda/lock.json`. Never fork or edit WDA in place: branding goes in
  `wda/branding.json`, files in `wda/overlay/`, code changes in `wda/patches/*.patch`.
- Device actions live in `src/actions.ts` (Silkweave): one definition serves the CLI, MCP stdio/HTTP and the REST API.
  `src/cli.ts` wires the adapters; setup actions (`build`, `update`, `devices`, `serve`) are CLI-only.
- State lives in `~/.device-mcp` (config incl. the HTTP bearer token, sources, work copy, build, logs, shots).
- The phone belongs to a person: never launch or switch apps, press home or start the runner without asking.
  The same rules go to MCP clients as server `instructions` in `src/cli.ts`: keep the two in sync.
- Coordinates are points; a screenshot at scale 1 is one pixel per point.

## Wrapup Config

- check: `pnpm typecheck`
- test: skip (needs the phone; smoke by hand: `start`, `status`, `screenshot`, `tree`)
- push: yes (origin: github.com/tobiasstrebitzer/device-mcp, private)
- version_bump: no
- publish: no
- co_authored_by: no (global)
- docs: README.md + this file (AGENTS.md)
- frontend_smoke: not configured
