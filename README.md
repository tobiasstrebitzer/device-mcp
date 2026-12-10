# Device MCP

Drive a physical iPhone from agents: taps, typing, swipes, screenshots and the accessibility tree, without iPhone
Mirroring. Under the hood it runs [WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent)
(Appium's XCTest server) on the phone, built from a pinned upstream release with our own branding and patches.

Requirements: macOS with Xcode, Node 24+, `iproxy` (`brew install libimobiledevice`), a paired iPhone with Developer
Mode on and **Settings > Developer > Enable UI Automation** on, and an Apple Development signing team.

## Setup

```sh
pnpm install
echo '{"team":"<TEAM_ID>"}' > ~/.device-mcp/config.json   # optional: "device" (udid or name), "port", "bundleId"
node src/cli.ts build      # fetches the release pinned in wda/lock.json, applies overlay + patches, builds and signs
node src/cli.ts start      # installs and runs the runner on the phone, forwards :8100
```

## Use

Every device action is defined once in `src/actions.ts` with [Silkweave](https://silkweave.dev) and served as a CLI, an
MCP server (stdio or HTTP) and a REST API. Coordinates are points (iPhone 16e: 390x844); a screenshot at the default
scale 1 maps one pixel to one point. Each action reports the frontmost app; add `--screenshot` (MCP: `screenshot: true`)
to get a screenshot back.

CLI (`node src/cli.ts --help`, `<command> --help`):

```sh
node src/cli.ts status | start | stop
node src/cli.ts screenshot [name] [--scale 2] [--format png]   # writes ~/.device-mcp/shots/<name>.jpg
node src/cli.ts tree [--all]
node src/cli.ts tap X Y | double-tap X Y | long-press X Y [--seconds 2] | tap-text "Allow" [--type Button]
node src/cli.ts swipe X1 Y1 X2 Y2 [--seconds 0.3] | type "hi" | press-button home | wait-for "Done" [--gone]
node src/cli.ts app launch|activate|terminate <bundle-id>
node src/cli.ts devices | update | build
```

MCP over stdio:

```sh
claude mcp add device --scope user -- node /path/to/device-mcp/src/cli.ts mcp
```

Tools: `Status`, `Start`, `Stop`, `Screenshot`, `Tree`, `Tap`, `TapText`, `DoubleTap`, `LongPress`, `Swipe`, `Type`,
`PressButton`, `WaitFor`, `App`.

MCP over HTTP plus the REST API, both behind a bearer token (`"token"` in `~/.device-mcp/config.json`, generated on
first use, or `DEVICE_MCP_TOKEN`):

```sh
node src/cli.ts serve [--host 0.0.0.0] [--port 8787] [--api-port 8788]
claude mcp add device --transport http http://<mac>:8787/mcp --header "Authorization: Bearer <token>"
curl -H "Authorization: Bearer <token>" http://<mac>:8788/status        # queries are GET, actions POST JSON
```

The REST API's reference UI is at `http://<mac>:8788/` (needs the token too). The default host `127.0.0.1` only accepts
this Mac; use `--host 0.0.0.0` for other machines.

## WebDriverAgent changes

The upstream project is never forked. Each build starts from the pinned release and layers our changes on top:

- `wda/lock.json`: the pinned release; `device-mcp update` moves it to the newest `appium-webdriveragent@x.y.z` tag.
- `wda/branding.json`: display name (written into the runner's Info.plist, then re-signed) and bundle id.
- `wda/overlay/`: files copied over the upstream tree (the app icon lives here).
- `wda/patches/*.patch`: code changes, applied in order with `git apply`. Make one by editing `~/.device-mcp/work` after
  a build and running `git diff --no-index` against the pristine copy in `~/.device-mcp/sources/<commit>/packages/webdriveragent`.
  An update whose patch no longer applies fails and names the patch; the previous build keeps working.

`scripts/icon.swift` renders the icon. `0001-welcome-screen.patch` shows a welcome screen (status and LAN address) in the
runner app while it runs; the build also adds `UILaunchScreen` to its Info.plist so iOS does not letterbox it.

The runner app's executable is Apple's XCTRunner: it only runs while `start` holds a test session. Opened from the home
screen it quits at once, and that is expected.

## Troubleshooting

- "Timed out while enabling automation mode": turn on Enable UI Automation, unlock the phone, enter the passcode if asked.
- "Unlock ... to Continue": the phone is locked; the runner waits until it is unlocked.
- "Not authorized for performing UI testing actions" (`status` says "up but not authorized"): iOS revoked automation
  while the runner kept running. Unlock the phone, check Enable UI Automation, then `start` (it restarts a runner that
  answers but is not authorized).
- The passcode prompt on every `start` is iOS asking to enable automation mode; it cannot be skipped. Keep the runner
  running (`start` reuses it) instead of restarting it.
- Opening the runner app from an agent: `app activate` does not bring it to the front, tap its home-screen icon instead.
  Never `app launch` it (that restarts the test runner and kills WDA). Taps inside the runner app itself take about a
  minute, because XCTest waits for its own app to go idle; taps in other apps are fast.
- Logs: `~/.device-mcp/run/{build,runner,iproxy}.log`.
