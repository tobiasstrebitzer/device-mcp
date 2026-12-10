# Device MCP

Drives a physical iPhone through WebDriverAgent (WDA): build pipeline, CLI and stdio MCP server. Read `README.md` first.

- TypeScript run directly by Node 24 (type stripping) in the checkout, imports use `.ts`, erasable syntax only.
  npm can't strip types inside `node_modules`, so `prepack` bundles `src/cli.ts` into `dist/cli.js` (esbuild,
  `scripts/bundle.ts`, dependencies external); `bin` points there. Users run `npx device-mcp setup`.
- `src/wda.ts` builds WDA from the release pinned in `wda/lock.json`. Never fork or edit WDA in place: branding goes in
  `wda/branding.json`, files in `wda/overlay/`, code changes in `wda/patches/*.patch`.
- Device actions live in `src/actions.ts` (Silkweave): one definition serves the CLI, MCP stdio/HTTP and the REST API.
  `src/cli.ts` wires the adapters; setup actions (`setup`, `doctor`, `build`, `update`, `devices`, `serve`) are
  CLI-only. `src/setup.ts` holds the checks; `setup` fixes, `doctor` only reports.
- The USB port forward is `src/usbmux.ts` (usbmuxd protocol), run by `start` as `cli.ts __forward` in the background.
- Recording: `recorder/rec.swift` (CoreMediaIO screen capture + AVCaptureMovieFileOutput, shipped as source and
  compiled with swiftc into `~/.device-mcp/bin`), driven by `src/recorder.ts`; `src/frames.ts` analyses with ffmpeg.
  Non-query actions are logged into the running recording by the `legible` wrapper in `src/actions.ts`.
- `wda/lock.json` ships with the package; `update` in an npm install writes `~/.device-mcp/lock.json` (newer wins).
  The default bundle id is per team (`<branding id>.<team>`): bundle ids belong to the first team that registers them.
- State lives in `~/.device-mcp` (config incl. the HTTP bearer token, sources, work copy, build, logs, shots).
- The phone belongs to a person: never launch or switch apps, press home or start the runner without asking.
  The same rules go to MCP clients as server `instructions` in `src/cli.ts`: keep the two in sync.
- Coordinates are points; a screenshot at scale 1 is one pixel per point.
- Tree reads skip WDA's `visible` attribute (15 s vs 0.3 s on a 700-element screen; `tree.ts` judges visibility by the
  rect) and every session lowers WDA's idle wait to 1 s (`SESSION_SETTINGS` in `src/client.ts`). Keep both.

## Wrapup Config

- check: `pnpm typecheck`
- test: skip (needs the phone; smoke by hand: `start`, `status`, `screenshot`, `tree`)
- push: yes (origin: github.com/tobiasstrebitzer/device-mcp, private)
- version_bump: yes (`npm version patch|minor --no-git-tag-version` when shipping user-facing changes)
- publish: yes, from CI: commit, `git tag v<version>`, `git push --follow-tags`. `.github/workflows/release.yml`
  publishes to npm (trusted publishing, no token) and creates the GitHub release. Never publish by hand.
- co_authored_by: no (global)
- docs: README.md + this file (AGENTS.md)
- frontend_smoke: not configured
