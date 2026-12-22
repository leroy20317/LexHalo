import AppKit
import CoreGraphics
import Dispatch
import Foundation
import ImageIO
import Vision

struct HelperError: Error, LocalizedError {
    let code: String
    let message: String
    var errorDescription: String? { "\(code): \(message)" }
}

var cachedAccurateLanguages: [String]?
var cachedFastLanguages: Set<String>?

func json(_ value: Any) {
    guard JSONSerialization.isValidJSONObject(value),
          let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8)
    else {
        fputs("{\"ok\":false,\"class\":\"system\",\"error\":\"json_encode\"}\n", stderr)
        exit(2)
    }
    FileHandle.standardOutput.write(Data((text + "\n").utf8))
}

func supportedLanguages() throws -> [String] {
    if let cached = cachedAccurateLanguages {
        return cached
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    let langs = try request.supportedRecognitionLanguages()
    cachedAccurateLanguages = langs
    return langs
}

func supportedFastLanguages() throws -> Set<String> {
    if let cached = cachedFastLanguages {
        return cached
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .fast
    let langs = Set(try request.supportedRecognitionLanguages())
    cachedFastLanguages = langs
    return langs
}

func renderText(path: String, text: String) throws {
    let size = NSSize(width: 480, height: 96)
    let image = NSImage(size: size)
    image.lockFocus()
    NSColor.white.setFill()
    NSBezierPath.fill(NSRect(origin: .zero, size: size))
    let attrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 22),
        .foregroundColor: NSColor.black,
    ]
    (text as NSString).draw(in: NSRect(x: 16, y: 28, width: 448, height: 52), withAttributes: attrs)
    image.unlockFocus()
    guard let tiff = image.tiffRepresentation,
          let rep = NSBitmapImageRep(data: tiff),
          let png = rep.representation(using: .png, properties: [:])
    else {
        throw HelperError(code: "render_failed", message: path)
    }
    try png.write(to: URL(fileURLWithPath: path))
}

func loadImage(path: String) throws -> CGImage {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else {
        throw HelperError(code: "cannot_load_image", message: path)
    }
    guard let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw HelperError(code: "cannot_decode_image", message: path)
    }
    return image
}

func loadImage(data: Data) throws -> CGImage {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil) else {
        throw HelperError(code: "cannot_load_image", message: "memory")
    }
    guard let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw HelperError(code: "cannot_decode_image", message: "memory")
    }
    return image
}

func recognize(image: CGImage, langs: [String]) throws -> [String: Any] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    let queried = try supportedLanguages()
    let allowed = Set(queried)
    let requested: [String]
    if langs.isEmpty {
        requested = ["zh-Hans", "en-US", "en"].filter { allowed.contains($0) }
    } else {
        requested = langs.filter { allowed.contains($0) }
        if requested.isEmpty {
            return [
                "ok": false,
                "class": "language_unsupported",
                "error": "requested languages not in Vision list",
                "requested": langs,
                "supported": queried,
                "text": "",
                "observation_count": 0,
                "image_width": image.width,
                "image_height": image.height,
            ]
        }
    }
    if !requested.isEmpty {
        request.recognitionLanguages = requested
    }
    let fastLanguages = try supportedFastLanguages()
    if !requested.isEmpty && requested.allSatisfy({ fastLanguages.contains($0) }) {
        request.recognitionLevel = .fast
    } else {
        request.recognitionLevel = .accurate
    }
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    try handler.perform([request])
    let observations = request.results ?? []
    let imgW = Double(image.width)
    let imgH = Double(image.height)
    var linesText: [String] = []
    var structuredLines: [[String: Any]] = []
    for obs in observations {
        guard let candidate = obs.topCandidates(1).first else { continue }
        let str = candidate.string
        linesText.append(str)
        let bb = obs.boundingBox
        let x = bb.origin.x * imgW
        let y = (1.0 - bb.origin.y - bb.size.height) * imgH
        let w = bb.size.width * imgW
        let h = bb.size.height * imgH
        let quad: [[Double]] = [
            [x, y],
            [x + w, y],
            [x + w, y + h],
            [x, y + h],
        ]
        structuredLines.append([
            "text": str,
            "quad": quad,
            "confidence": Double(candidate.confidence),
        ])
    }
    let text = linesText.joined(separator: "\n")
    let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return [
        "ok": true,
        "class": empty ? "no_text" : "ok",
        "text": text,
        "lines": structuredLines,
        "char_len": text.count,
        "observation_count": observations.count,
        "used_languages": request.recognitionLanguages,
        "supported": queried,
        "image_width": image.width,
        "image_height": image.height,
    ]
}

func recognize(path: String, langs: [String]) throws -> [String: Any] {
    let image = try loadImage(path: path)
    return try recognize(image: image, langs: langs)
}

final class IdleWatchdog {
    private let queue = DispatchQueue(label: "lexhalo.ocr.idle")
    private let idleMs: Int
    private var item: DispatchWorkItem?

    init(idleMs: Int) {
        self.idleMs = idleMs
    }

    func cancel() {
        queue.sync {
            item?.cancel()
            item = nil
        }
    }

    func arm() {
        guard idleMs > 0 else { return }
        queue.sync {
            item?.cancel()
            let work = DispatchWorkItem { exit(0) }
            item = work
            queue.asyncAfter(deadline: .now() + .milliseconds(idleMs), execute: work)
        }
    }
}

func serve(idleMs: Int) {
    let watchdog = IdleWatchdog(idleMs: idleMs)
    watchdog.arm()
    while let line = readLine(strippingNewline: true) {
        watchdog.cancel()
        if line.isEmpty {
            watchdog.arm()
            continue
        }
        autoreleasepool {
            do {
                guard let req = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                      let op = req["op"] as? String
                else {
                    json(["ok": false, "class": "system", "error": "invalid_request"])
                    return
                }
                if op == "quit" {
                    exit(0)
                }
                if op == "languages" {
                    let langs = try supportedLanguages()
                    json(["ok": true, "languages": langs])
                    return
                }
                if op == "recognize" {
                    let langs = (req["langs"] as? [String]) ?? []
                    if let b64 = req["image_base64"] as? String {
                        guard let data = Data(base64Encoded: b64) else {
                            json(["ok": false, "class": "system", "error": "invalid_base64"])
                            return
                        }
                        let image = try loadImage(data: data)
                        let result = try recognize(image: image, langs: langs)
                        json(result)
                        return
                    }
                    if let path = req["path"] as? String {
                        let result = try recognize(path: path, langs: langs)
                        json(result)
                        return
                    }
                    json(["ok": false, "class": "system", "error": "missing_image"])
                    return
                }
                json(["ok": false, "class": "system", "error": "unknown_op"])
            } catch {
                json(["ok": false, "class": "system", "error": String(describing: error)])
            }
        }
        watchdog.arm()
    }
    watchdog.cancel()
    exit(0)
}

let args = Array(CommandLine.arguments.dropFirst())
do {
    if args.first == "serve" {
        var idleMs = 150_000
        if let idx = args.firstIndex(of: "--idle-ms"), idx + 1 < args.count,
           let parsed = Int(args[idx + 1]), parsed >= 0
        {
            idleMs = parsed
        }
        serve(idleMs: idleMs)
    }
    if args.first == "languages" {
        let langs = try supportedLanguages()
        json(["ok": true, "languages": langs])
        exit(0)
    }
    if args.first == "render" {
        guard args.count >= 3 else {
            throw HelperError(code: "usage", message: "render <png> <text>")
        }
        try renderText(path: args[1], text: args[2])
        json(["ok": true, "path": args[1]])
        exit(0)
    }
    if args.first == "recognize" {
        guard args.count >= 2 else {
            throw HelperError(code: "usage", message: "recognize <png> [--langs a,b]")
        }
        let path = args[1]
        var langs: [String] = []
        if let idx = args.firstIndex(of: "--langs"), idx + 1 < args.count {
            langs = args[idx + 1].split(separator: ",").map(String.init).filter { !$0.isEmpty }
        }
        let result = try recognize(path: path, langs: langs)
        json(result)
        exit((result["ok"] as? Bool) == true ? 0 : 3)
    }
    throw HelperError(code: "usage", message: "serve | languages | recognize <png> [--langs a,b]")
} catch {
    json(["ok": false, "class": "system", "error": String(describing: error)])
    exit(1)
}
