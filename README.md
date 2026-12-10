<p align="center">
  <img src="docs/logo.png" width="128" alt="Device MCP logo">
</p>

<h1 align="center">Device MCP</h1>

<p align="center">
  <b>Let your agents use a real iPhone.</b><br>
  Taps, typing, swipes, screenshots and the accessibility tree on a physical device,<br>
  served as an MCP server, a CLI and a REST API.
</p>

<p align="center">
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-macOS%20%E2%86%92%20iOS-4514D6">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A524-0192A6">
  <img alt="MCP" src="https://img.shields.io/badge/MCP-stdio%20%7C%20HTTP-FA9D0E">
  <img alt="WebDriverAgent" src="https://img.shields.io/badge/WebDriverAgent-17.2.3-12E7DD">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#tools">Tools</a> ·
  <a href="#serve-over-the-network">Network</a> ·
  <a href="#webdriveragent-changes">WebDriverAgent changes</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
</p>

---

## Why Device MCP

Testing an iOS app with an agent usually means a simulator, or iPhone Mirroring and pixel guessing. Neither one
behaves like the phone in your pocket: no camera, no real accounts and payment sheets, and no apps that only run on
the device.

Device MCP drives the phone itself through [WebDriverAgent](https://github.com/appium/appium-ios/tree/main/packages/webdriveragent),
Appium's XCTest server, which it builds from a pinned upstream release:

| | |
| --- | --- |
| 📱 **The real device** | A paired iPhone over USB or Wi-Fi. No simulator, no screen mirroring. |
| 🌳 **Accessibility tree** | A compact tree of the frontmost app (type, label, tap center, size), so agents tap elements by name instead of guessing coordinates. |
| 🖼️ **Cheap screenshots** | At scale 1 one pixel is one point, so coordinates in a screenshot are tap coordinates. Use 2 or 3 to read small text. |
| 🧩 **One definition, three surfaces** | Each action is defined once with [Silkweave](https://silkweave.dev) and served as MCP (stdio or HTTP), a CLI and a REST API with docs. |
| 🔒 **Token on the network** | HTTP MCP and REST need a bearer token and listen on localhost unless you open them up. |
| 🧱 **Upstream, never forked** | Every build starts from the pinned WebDriverAgent release and adds our branding, files and patches on top. Updating is one command. |
| 🙋 **Polite by default** | The phone belongs to a person. The server's MCP instructions tell agents to ask before launching apps, pressing home or starting the runner, and how to find tap targets. |

## Requirements

- macOS with Xcode and an Apple Development signing team
- Node 24+ and pnpm
- `iproxy`: `brew install libimobiledevice`
- A paired iPhone with **Developer Mode** on and **Settings > Developer > Enable UI Automation** on

## Quick start

1. **Install and build** the runner:

   ```sh
   git clone git@github.com:tobiasstrebitzer/device-mcp.git && cd device-mcp
   pnpm install
   mkdir -p ~/.device-mcp && echo '{"team":"<TEAM_ID>"}' > ~/.device-mcp/config.json
   node src/cli.ts build     # fetch the pinned release, apply overlay + patches, build and sign
   ```

2. **Start it** on the phone (unlock it; iOS may ask for the passcode to enable automation):

   ```sh
   node src/cli.ts start     # installs and runs the runner, forwards :8100
   node src/cli.ts status
   ```

3. **Connect your agent** (user scope, so every project sees it):

   ```sh
   claude mcp add device --scope user -- node "$PWD/src/cli.ts" mcp
   ```

   Any MCP client that can start a stdio server works with the same command.

4. **Ask it something:**

   > Take a screenshot of my phone and tell me which app is open.

## Tools

Every action reports the frontmost app afterwards. Pass `screenshot: true` (CLI: `--screenshot`) to get a screenshot
back with the result.

| MCP tool | CLI | What it does |
| --- | --- | --- |
| `Status` | `status` | Device, runner state, screen size and frontmost app. |
| `Start`, `Stop` | `start`, `stop` | Start or stop WebDriverAgent and the port forward. `Start` asks first. |
| `Screenshot` | `screenshot [name] [--scale 2] [--format png]` | Screenshot, also saved to `~/.device-mcp/shots/`. |
| `Tree` | `tree [--all]` | Compact accessibility tree with tap centers, in points. |
| `TapText` | `tap-text "Allow" [--type Button]` | Tap the element whose label, name or value matches. Better than guessing coordinates. |
| `Tap`, `DoubleTap`, `LongPress` | `tap X Y`, `double-tap X Y`, `long-press X Y [--seconds 2]` | Touch at a point. |
| `Swipe` | `swipe X1 Y1 X2 Y2 [--seconds 0.3]` | Scroll, swipe, pull to refresh; short durations flick. |
| `Type` | `type "hi"` | Type into the focused field; `\n` presses return. |
| `WaitFor` | `wait-for "Done" [--gone]` | Wait until an element appears or disappears. |
| `PressButton` | `press-button home` | Hardware buttons. Asks first. |
| `App` | `app launch\|activate\|terminate <bundle-id>` | Launch, activate or terminate an app. Asks first. |

Setup commands are CLI-only: `devices` (paired devices), `update` (pin the latest WebDriverAgent release), `build`
and `serve`. See `node src/cli.ts --help` and `<command> --help`.

Coordinates are points (an iPhone 16e is 390×844).

## How it works

```
 agent ──MCP stdio──▶ device-mcp mcp ─┐
 agent ──MCP HTTP───▶ :8787/mcp      ─┼─▶ USB (iproxy :8100) or Wi-Fi ──▶ WebDriverAgent ──XCTest──▶ iOS
 curl  ──REST───────▶ :8788          ─┤                                   (runner app on the phone)
 you   ──CLI────────▶ node src/cli.ts ┘
```

Configuration lives in `~/.device-mcp/config.json` (or `DEVICE_MCP_HOME`):

| Key | Default | Meaning |
| --- | --- | --- |
| `team` | (required) | Apple Development team id for signing (or `DEVICE_MCP_TEAM`). |
| `device` | first paired device | UDID or device name (or `DEVICE_MCP_DEVICE`). |
| `port` | `8100` | Local port forwarded to WebDriverAgent (or `DEVICE_MCP_PORT`). |
| `bundleId` | from `wda/branding.json` | Bundle id of the runner app. |
| `token` | generated on first use | Bearer token for HTTP MCP and REST (or `DEVICE_MCP_TOKEN`). |

The same directory holds the fetched sources, the work copy, the build, logs and screenshots.

## Serve over the network

Run Device MCP on the Mac the phone is plugged into, and let agents on other machines use it over your LAN or
Tailscale:

```sh
# On the Mac with the phone
node src/cli.ts serve --host 0.0.0.0          # MCP on :8787, REST on :8788

# On any other machine
claude mcp add device --transport http http://<mac>:8787/mcp --header "Authorization: Bearer <token>"
curl -H "Authorization: Bearer <token>" http://<mac>:8788/status   # queries are GET, actions POST JSON
```

- Both need the token (`"token"` in `~/.device-mcp/config.json`). The REST reference UI is at `http://<mac>:8788/`.
- The default host `127.0.0.1` only accepts this Mac.
- Plain HTTP: use it on networks you trust, or over Tailscale, WireGuard or SSH.

## WebDriverAgent changes

The upstream project is never forked. Each build starts from the pinned release and layers our changes on top:

- `wda/lock.json`: the pinned release. `node src/cli.ts update` moves it to the newest `appium-webdriveragent@x.y.z` tag.
- `wda/branding.json`: display name (written into the runner's Info.plist, then re-signed) and bundle id.
- `wda/overlay/`: files copied over the upstream tree (the app icon lives here; `scripts/icon.swift` renders it).
- `wda/patches/*.patch`: code changes, applied in order with `git apply`. To make one, edit `~/.device-mcp/work` after
  a build and run `git diff --no-index` against the pristine copy in
  `~/.device-mcp/sources/<commit>/packages/webdriveragent`. If an update breaks a patch, the build fails and names
  the patch; the previous build keeps working.

`0001-welcome-screen.patch` shows a welcome screen (status and LAN address) in the runner app while it runs. The build
also adds `UILaunchScreen` to the Info.plist so iOS does not letterbox it.

The runner app's executable is Apple's XCTRunner: it only runs while `start` holds a test session. If you open it from
the home screen it quits straight away, and that is expected.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| "Timed out while enabling automation mode" | Turn on Enable UI Automation, unlock the phone, enter the passcode if asked. |
| "Unlock ... to Continue" | The phone is locked; the runner waits until it is unlocked. |
| `status` says "up but not authorized" | iOS revoked automation while the runner kept running. Unlock, check Enable UI Automation, then `start` (it restarts the runner). |
| Passcode prompt on every `start` | That's iOS enabling automation mode and it can't be skipped. Keep the runner running (`start` reuses it). |
| Can't bring the runner app to the front | `app activate` doesn't work on it; tap its home-screen icon. Never `app launch` it: that restarts the test runner and kills WebDriverAgent. |
| Taps in the runner app take about a minute | XCTest waits for its own app to go idle. Taps in other apps are fast. |

Logs: `~/.device-mcp/run/{build,runner,iproxy}.log`.
