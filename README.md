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
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522.12-0192A6">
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

- A Mac with Xcode and an Apple ID signed in to Xcode (a free account works)
- Node 22.12+
- An iPhone with **Developer Mode** on and **Settings > Developer > Enable UI Automation** on
- Optional, for measuring recordings: `ffmpeg` (`brew install ffmpeg`)

`setup` checks all of this and tells you how to fix what is missing. Nothing else to install: the USB port forward
is built in.

## Quick start

```sh
npx device-mcp setup
```

Setup walks you through it and only asks when something needs doing:

1. **Checks this Mac:** Xcode, its license and first launch, the iOS SDK, git. Offers to run the fix where there is one.
2. **Picks a signing team** from the Apple Development certificates in your keychain and gives the runner its own
   bundle id (`bi.atomic.devicemcp.<team>`).
3. **Checks the phone:** paired with this Mac, Developer Mode on.
4. **Builds the runner:** fetches the pinned WebDriverAgent release, applies our changes, builds and signs it
   (1 to 3 minutes the first time).
5. **Starts it** if you say yes: unlock the phone; iOS may ask for the passcode to enable automation.
6. **Connects Claude Code** (`claude mcp add device --scope user -- npx -y device-mcp mcp`) and prints the
   command for any other MCP client.

Then ask your agent:

> Take a screenshot of my phone and tell me which app is open.

Prefer a fixed install? `npm install -g device-mcp && device-mcp setup` registers `device-mcp mcp` instead, which
starts faster. Run `device-mcp doctor` any time to check everything without changing anything.

### From source

Needs Node 24+ (it runs the TypeScript directly) and pnpm.

```sh
git clone git@github.com:tobiasstrebitzer/device-mcp.git && cd device-mcp
pnpm install
node src/cli.ts setup     # registers `node <checkout>/src/cli.ts mcp`
```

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
| `Record` | `record [--tap-text "Back"] [--before 0.5] [--after 2]` | Record a transition around one tap (USB). |
| `RecordStart`, `RecordStop` | `record-start [name]`, `record-stop` | Record anything in between; touches made meanwhile are logged with their time. |
| `Frames` | `frames <file.mov> [--crop 0,0,390,120] [--sheet 12]` | Measure a recording frame by frame: change per frame, the box that moved, motion segments, dropped frames, contact sheet. |

Setup commands are CLI-only: `setup`, `doctor`, `devices` (paired devices), `update` (pin the latest WebDriverAgent
release), `build` and `serve`. See `device-mcp --help` and `<command> --help`.

Coordinates are points (an iPhone 16e is 390×844).

## Recording transitions

Screen recording measures what screenshots can't: how long a transition takes and whether it drops frames. It
uses the same path as QuickTime (the phone's screen as a capture device over USB): full resolution at 60 fps,
with nothing extra running on the phone, so the measurement doesn't slow the app down.

```sh
device-mcp record --tap-text "General" --after 1.5      # -> ~/.device-mcp/recordings/<time>.mov (+ .json)
device-mcp frames ~/.device-mcp/recordings/<time>.mov --sheet 12
```

Output looks like this (illustrative numbers):

```
1170x2532 @3x (390x844 pt), 2.05 s, 121 frames (avg 59 fps, variable: no frames while still)
event 2310-2402 ms: tap {"x":195,"y":336,"element":"Cell \"General\""}
motion 2471-2904 ms (433 ms, 27 frames, longest gap 33.3 ms, ~1 dropped at 60 fps, +161 ms after tap sent (+69 after confirmed)); ink x 16..374 -> 16..374
frame     t_ms    dt  change  changed box (pt)
   31    571.2  33.4    6.10  0,47 -> 390,844
```

- Videos have a variable frame rate: iOS sends no frames while the screen is still, so `dt` is the real gap and a
  gap above 16.7 ms during motion is a dropped frame.
- Touches and app commands are logged when they are sent to WebDriverAgent and when it confirms them (the touch
  lands in between), so each motion segment says how long after the touch it began. TapText reads the element tree
  first; that time is not counted.
- Each segment also reports the ink box (content that differs from the background) before and after, so a size
  change shows up without looking at frames.
- `--crop x,y,w,h` (points) limits the analysis to a region, e.g. the navigation bar. `--from/--to` (seconds) to a
  time window. `--sheet N` saves a contact sheet of the first motion, cropped when `--crop` is set (MCP returns it
  as an image).
- The recorder (`recorder/rec.swift`) is compiled with `swiftc` on first use into `~/.device-mcp/bin`. macOS asks
  for camera access once, for the app that runs device-mcp (`setup` triggers the prompt).

## How it works

```
 agent ──MCP stdio──▶ device-mcp mcp ─┐
 agent ──MCP HTTP───▶ :8787/mcp      ─┼─▶ USB (usbmuxd :8100) or Wi-Fi ──▶ WebDriverAgent ──XCTest──▶ iOS
 curl  ──REST───────▶ :8788          ─┤                                    (runner app on the phone)
 you   ──CLI────────▶ device-mcp     ─┘
```

Configuration lives in `~/.device-mcp/config.json` (or `DEVICE_MCP_HOME`):

| Key | Default | Meaning |
| --- | --- | --- |
| `team` | chosen by `setup` | Apple Development team id for signing (or `DEVICE_MCP_TEAM`). |
| `device` | first paired device | UDID or device name (or `DEVICE_MCP_DEVICE`). |
| `port` | `8100` | Local port forwarded to WebDriverAgent (or `DEVICE_MCP_PORT`). |
| `bundleId` | `wda/branding.json` id + `.<team>` | Bundle id of the runner app. Bundle ids belong to the first team that registers them. |
| `token` | generated on first use | Bearer token for HTTP MCP and REST (or `DEVICE_MCP_TOKEN`). |

The same directory holds the fetched sources, the work copy, the build, logs and screenshots. Over USB, `start`
runs a small port forward in the background that talks to macOS's usbmuxd directly (no `iproxy` needed).

## Serve over the network

Run Device MCP on the Mac the phone is plugged into, and let agents on other machines use it over your LAN or
Tailscale:

```sh
# On the Mac with the phone
device-mcp serve --host 0.0.0.0               # MCP on :8787, REST on :8788

# On any other machine
claude mcp add device --transport http http://<mac>:8787/mcp --header "Authorization: Bearer <token>"
curl -H "Authorization: Bearer <token>" http://<mac>:8788/status   # queries are GET, actions POST JSON
```

- Both need the token (`"token"` in `~/.device-mcp/config.json`). The REST reference UI is at `http://<mac>:8788/`.
- The default host `127.0.0.1` only accepts this Mac.
- Plain HTTP: use it on networks you trust, or over Tailscale, WireGuard or SSH.

## WebDriverAgent changes

The upstream project is never forked. Each build starts from the pinned release and layers our changes on top:

- `wda/lock.json`: the pinned release. `device-mcp update` moves it to the newest `appium-webdriveragent@x.y.z` tag
  (in a checkout it rewrites `wda/lock.json`; in an npm install it pins in `~/.device-mcp/lock.json`, and the newer
  of the two wins).
- `wda/branding.json`: display name (written into the runner's Info.plist, then re-signed) and bundle id.
- `wda/overlay/`: files copied over the upstream tree (the app icon lives here; `scripts/icon.swift` renders it).
- `wda/patches/*.patch`: code changes, applied in order with `git apply`. To make one, edit `~/.device-mcp/work` after
  a build and run `git diff --no-index` against the pristine copy in
  `~/.device-mcp/sources/<commit>/packages/webdriveragent`. If an update breaks a patch, the build fails and names
  the patch; the previous build keeps working.
- `build` stamps the build with the pin, team, bundle id and a hash of the branding, overlay and patches, so `setup`
  and `doctor` know when it needs rebuilding.

`0001-welcome-screen.patch` shows a welcome screen (status and LAN address) in the runner app while it runs. The build
also adds `UILaunchScreen` to the Info.plist so iOS does not letterbox it.

The runner app's executable is Apple's XCTRunner: it only runs while `start` holds a test session. If you open it from
the home screen it quits straight away, and that is expected.

## Troubleshooting

Start with `device-mcp doctor`: it checks Xcode, signing, the phone and the build, and says what to do.

| Symptom | Fix |
| --- | --- |
| "Timed out while enabling automation mode" | Turn on Enable UI Automation, unlock the phone, enter the passcode if asked. |
| "Unlock ... to Continue" | The phone is locked; the runner waits until it is unlocked. |
| `status` says "up but not authorized" | iOS revoked automation while the runner kept running. Unlock, check Enable UI Automation, then `start` (it restarts the runner). |
| Passcode prompt on every `start` | That's iOS enabling automation mode and it can't be skipped. Keep the runner running (`start` reuses it). |
| Can't bring the runner app to the front | `app activate` doesn't work on it; tap its home-screen icon. Never `app launch` it: that restarts the test runner and kills WebDriverAgent. |
| Taps in the runner app take about a minute | XCTest waits for its own app to go idle. Taps in other apps are fast. |
| Build fails with "is not installed" | Download the iOS platform: `xcodebuild -downloadPlatform iOS`. |
| Build fails because the bundle id "is not available" | Another team owns it: set a different `"bundleId"` in `~/.device-mcp/config.json`. |
| `tree`, `tap-text` or `wait-for` time out in a busy app | Long or still-loading lists (food delivery, shopping, feeds) can make the tree slow to read. Use `screenshot` and `tap` with coordinates on those screens. |
| `status` says "stopped" after the phone was locked | iOS withdraws UI automation on lock and the runner exits. Unlock the phone and `start` again. |
| Recording says camera access is denied | System Settings > Privacy & Security > Camera: allow the app that runs device-mcp (Terminal, your editor or MCP client). |
| "no iPhone screen capture device" | Recording needs USB: connect the phone with a cable, unlock it and trust this Mac. |

Logs: `~/.device-mcp/run/{build,runner,forward,record}.log`.

## License

MIT
