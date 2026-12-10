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

CLI: `node src/cli.ts shot | tree | tap X Y | tap-text "Allow" | swipe X1 Y1 X2 Y2 | type "hi" | wait "Done" | launch <id>`.
Coordinates are points (iPhone 16e: 390x844); a screenshot at the default scale 1 maps one pixel to one point.

MCP (stdio):

```sh
claude mcp add device -- node /path/to/device-mcp/src/cli.ts mcp
```

Tools: `device_status`, `device_start`, `device_stop`, `screenshot`, `ui_tree`, `tap`, `tap_text`, `double_tap`,
`long_press`, `swipe`, `type_text`, `press_button`, `wait_for_text`, `app`. Each action reports the frontmost app.

## WebDriverAgent changes

The upstream project is never forked. Each build starts from the pinned release and layers our changes on top:

- `wda/lock.json`: the pinned release; `device-mcp update` moves it to the newest `appium-webdriveragent@x.y.z` tag.
- `wda/branding.json`: display name (written into the runner's Info.plist, then re-signed) and bundle id.
- `wda/overlay/`: files copied over the upstream tree (the app icon lives here).
- `wda/patches/*.patch`: code changes, applied in order with `git apply`. Make one by editing `~/.device-mcp/work` after
  a build and running `git diff --no-index` against the pristine copy in `~/.device-mcp/sources/<commit>/packages/webdriveragent`.
  An update whose patch no longer applies fails and names the patch; the previous build keeps working.

`scripts/icon.swift` renders the icon.

## Troubleshooting

- "Timed out while enabling automation mode": turn on Enable UI Automation, unlock the phone, enter the passcode if asked.
- "Unlock ... to Continue": the phone is locked; the runner waits until it is unlocked.
- "Not authorized for performing UI testing actions" (`status` says "up but not authorized"): iOS revoked automation
  while the runner kept running. Unlock the phone, check Enable UI Automation, then `start` (it restarts a runner that
  answers but is not authorized).
- The passcode prompt on every `start` is iOS asking to enable automation mode; it cannot be skipped. Keep the runner
  running (`start` reuses it) instead of restarting it.
- Logs: `~/.device-mcp/run/{build,runner,iproxy}.log`.
