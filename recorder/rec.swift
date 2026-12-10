// device-mcp recorder: records the screen of a USB-connected iPhone to a .mov (QuickTime's path: CoreMediaIO
// screen capture devices + AVCaptureMovieFileOutput). Records until SIGINT/SIGTERM or the maximum duration.
// Compiled on demand by src/recorder.ts with swiftc into ~/.device-mcp/bin/rec.
//
//   rec <out.mov> [udid] [maxSeconds]   record
//   rec --check [--request]             print camera authorization and capture devices as JSON (--request asks once)
//
// stdout lines: "DEVICE <name>", "RECORDING <unix ms>", "DONE <path>", "ERROR <message>"

import AVFoundation
import CoreMediaIO
import Foundation

func say(_ s: String) {
  print(s)
  fflush(stdout)
}

func fail(_ s: String) -> Never {
  say("ERROR \(s)")
  exit(1)
}

/// iOS devices only show up as capture devices once this is on (what QuickTime does).
func allowScreenCapture() {
  var prop = CMIOObjectPropertyAddress(
    mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
    mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
  var allow: UInt32 = 1
  CMIOObjectSetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &prop, 0, nil, UInt32(MemoryLayout<UInt32>.size), &allow)
}

func normalize(_ s: String) -> String { s.replacingOccurrences(of: "-", with: "").lowercased() }

/// The phone's screen is the muxed external device with model "iOS Device"; "<phone> Camera" is Continuity Camera.
func screens() -> [AVCaptureDevice] {
  AVCaptureDevice.DiscoverySession(deviceTypes: [.external], mediaType: .muxed, position: .unspecified)
    .devices.filter { $0.modelID == "iOS Device" }
}

func wait(_ seconds: Double) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }

func findScreen(_ udid: String?, timeout: Double) -> AVCaptureDevice? {
  let deadline = Date().addingTimeInterval(timeout)
  repeat {
    let all = screens()
    if let udid, let hit = all.first(where: { normalize($0.uniqueID) == normalize(udid) }) { return hit }
    if udid == nil, let first = all.first { return first }
    wait(0.25)
  } while Date() < deadline
  // The capture device id may not be the UDID on every model: with a single phone attached, take it.
  let all = screens()
  return all.count == 1 ? all[0] : nil
}

/// Asks for camera access once (macOS shows the prompt for the app that started us, e.g. Terminal).
func authorize() -> AVAuthorizationStatus {
  if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
    var answered = false
    AVCaptureDevice.requestAccess(for: .video) { _ in answered = true }
    let deadline = Date().addingTimeInterval(120)
    while !answered && Date() < deadline { wait(0.1) }
  }
  return AVCaptureDevice.authorizationStatus(for: .video)
}

let args = Array(CommandLine.arguments.dropFirst())
allowScreenCapture()

if args.first == "--check" {
  let status = args.contains("--request") ? authorize() : AVCaptureDevice.authorizationStatus(for: .video)
  wait(1.5)
  let list = screens().map { "{\"name\":\"\($0.localizedName)\",\"id\":\"\($0.uniqueID)\"}" }.joined(separator: ",")
  say("{\"authorization\":\(status.rawValue),\"devices\":[\(list)]}")
  exit(0)
}

guard let outPath = args.first else { fail("usage: rec <out.mov> [udid] [maxSeconds] | rec --check [--request]") }
let udid = args.count > 1 && !args[1].isEmpty ? args[1] : nil
let maxSeconds = args.count > 2 ? Double(args[2]) ?? 300 : 300

if authorize() == .denied {
  fail("camera access is denied for the app that started device-mcp: System Settings > Privacy & Security > Camera")
}
guard let device = findScreen(udid, timeout: 10) else {
  fail("no iPhone screen capture device: connect the phone by USB, unlock it and trust this Mac")
}
say("DEVICE \(device.localizedName)")

let session = AVCaptureSession()
do {
  let input = try AVCaptureDeviceInput(device: device)
  guard session.canAddInput(input) else { fail("cannot use \(device.localizedName) as input") }
  session.addInput(input)
} catch {
  fail("cannot open \(device.localizedName): \(error.localizedDescription)")
}
let output = AVCaptureMovieFileOutput()
output.maxRecordedDuration = CMTime(seconds: maxSeconds, preferredTimescale: 600)
guard session.canAddOutput(output) else { fail("cannot record from \(device.localizedName)") }
session.addOutput(output)

let url = URL(fileURLWithPath: outPath)
try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)

final class Recorder: NSObject, AVCaptureFileOutputRecordingDelegate {
  var stopping = false
  var attempts = 0

  func begin() {
    attempts += 1
    try? FileManager.default.removeItem(at: url)
    output.startRecording(to: url, recordingDelegate: self)
  }

  func fileOutput(_ o: AVCaptureFileOutput, didStartRecordingTo u: URL, from c: [AVCaptureConnection]) {
    say("RECORDING \(Int64(Date().timeIntervalSince1970 * 1000))")
  }

  func fileOutput(_ o: AVCaptureFileOutput, didFinishRecordingTo u: URL, from c: [AVCaptureConnection], error: Error?) {
    let finished = ((error as NSError?)?.userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool) ?? (error == nil)
    if finished {
      session.stopRunning()
      say("DONE \(u.path)")
      exit(0)
    }
    // Right after startRunning the output can refuse with "Cannot Record": retry a few times.
    if !stopping && attempts < 5 {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { self.begin() }
      return
    }
    fail("recording failed: \(error?.localizedDescription ?? "unknown error")")
  }
}

let recorder = Recorder()
var sources: [DispatchSourceSignal] = []
for sig in [SIGINT, SIGTERM] {
  signal(sig, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
  source.setEventHandler {
    recorder.stopping = true
    if output.isRecording {
      output.stopRecording()
    } else {
      say("ERROR stopped before recording started")
      exit(1)
    }
  }
  source.resume()
  sources.append(source)
}

session.startRunning()
DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { recorder.begin() }
RunLoop.main.run()
