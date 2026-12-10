import AppKit

let size = 1024.0
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon-1024.png"
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size), pixelsHigh: Int(size), bitsPerSample: 8,
                           samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let ctx = NSGraphicsContext.current!.cgContext

let gradient = NSGradient(colors: [NSColor(red: 0.08, green: 0.10, blue: 0.22, alpha: 1), NSColor(red: 0.20, green: 0.16, blue: 0.52, alpha: 1)])!
gradient.draw(in: NSRect(x: 0, y: 0, width: size, height: size), angle: 90)

let phone = NSBezierPath(roundedRect: NSRect(x: 322, y: 172, width: 380, height: 680), xRadius: 78, yRadius: 78)
phone.lineWidth = 34
NSColor.white.setStroke()
phone.stroke()

let notch = NSBezierPath(roundedRect: NSRect(x: 452, y: 772, width: 120, height: 26), xRadius: 13, yRadius: 13)
NSColor.white.setFill()
notch.fill()

let accent = NSColor(red: 0.38, green: 0.86, blue: 0.78, alpha: 1)
ctx.setStrokeColor(accent.withAlphaComponent(0.45).cgColor)
ctx.setLineWidth(18)
ctx.strokeEllipse(in: CGRect(x: 512 - 120, y: 470 - 120, width: 240, height: 240))
ctx.setStrokeColor(accent.cgColor)
ctx.setLineWidth(22)
ctx.strokeEllipse(in: CGRect(x: 512 - 70, y: 470 - 70, width: 140, height: 140))
ctx.setFillColor(accent.cgColor)
ctx.fillEllipse(in: CGRect(x: 512 - 30, y: 470 - 30, width: 60, height: 60))

NSGraphicsContext.current = nil
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
print(out)
