import AppKit
import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

struct MediaError: Error, LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

func outputJSON(_ dict: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8)
    else {
        fputs("{\"ok\":false,\"error\":\"json_encoding_failed\"}\n", stderr)
        exit(2)
    }
    FileHandle.standardOutput.write(Data((text + "\n").utf8))
}

func outputError(_ message: String, code: Int = 1) -> Never {
    outputJSON(["ok": false, "error": message])
    exit(Int32(code))
}

func readStdinData(maxBytes: Int = 32 * 1024 * 1024) -> Data {
    let handle = FileHandle.standardInput
    var collected = Data()
    while collected.count < maxBytes {
        let chunk = handle.readData(ofLength: 64 * 1024)
        if chunk.isEmpty { break }
        collected.append(chunk)
    }
    return collected
}

func extractImageData(from rawData: Data) -> Data {
    if rawData.isEmpty {
        return rawData
    }
    // Check if JSON
    if let json = try? JSONSerialization.jsonObject(with: rawData, options: []) as? [String: Any] {
        if let dataStr = json["data"] as? String {
            return decodeDataUrlOrBase64(dataStr)
        }
    }
    // Check if UTF-8 string containing data URL or base64
    if let text = String(data: rawData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) {
        if text.starts(with: "data:image/") || text.contains(";base64,") {
            return decodeDataUrlOrBase64(text)
        }
    }
    return rawData
}

func decodeDataUrlOrBase64(_ input: String) -> Data {
    var str = input.trimmingCharacters(in: .whitespacesAndNewlines)
    if let commaIdx = str.firstIndex(of: ",") {
        str = String(str[str.index(after: commaIdx)...])
    }
    if let data = Data(base64Encoded: str, options: [.ignoreUnknownCharacters]) {
        return data
    }
    return Data()
}

func normalizeImage(inputData: Data) {
    let maxBytes = 20 * 1024 * 1024
    if inputData.count > maxBytes {
        outputError("图片大小超限（最大支持 20MiB）")
    }
    if inputData.isEmpty {
        outputError("图片数据为空")
    }

    guard let src = CGImageSourceCreateWithData(inputData as CFData, nil) else {
        outputError("图片数据损坏或格式不受支持")
    }

    guard let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] else {
        outputError("图片数据损坏或格式不受支持")
    }

    let width = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
    let height = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
    if width <= 0 || height <= 0 {
        outputError("图片尺寸无效")
    }

    let pixelCount = Int64(width) * Int64(height)
    if pixelCount > 40_000_000 {
        outputError("图片分辨率超限（最大支持 4000 万像素）")
    }

    guard let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        outputError("图片解码失败")
    }

    let outData = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(outData as CFMutableData, "public.png" as CFString, 1, nil) else {
        outputError("PNG 编码器创建失败")
    }
    CGImageDestinationAddImage(dest, cgImage, nil)
    guard CGImageDestinationFinalize(dest) else {
        outputError("PNG 编码失败")
    }

    let base64 = (outData as Data).base64EncodedString()
    outputJSON([
        "ok": true,
        "imageDataUrl": "data:image/png;base64,\(base64)",
        "width": width,
        "height": height,
        "mimeType": "image/png"
    ])
}

func getPasteboard(name: String?) -> NSPasteboard {
    if let name = name, !name.isEmpty {
        return NSPasteboard(name: NSPasteboard.Name(name))
    }
    return NSPasteboard.general
}

func clipboardImageRead(pasteboardName: String?) {
    let pb = getPasteboard(name: pasteboardName)
    var imgData: Data? = nil
    if let data = pb.data(forType: .png) {
        imgData = data
    } else if let data = pb.data(forType: .tiff) {
        imgData = data
    } else {
        let types = pb.types ?? []
        for t in types {
            let raw = t.rawValue.lowercased()
            if raw.contains("png") || raw.contains("jpeg") || raw.contains("image") {
                if let d = pb.data(forType: t) {
                    imgData = d
                    break
                }
            }
        }
    }

    guard let rawData = imgData, !rawData.isEmpty else {
        outputError("剪贴板中没有图片")
    }

    normalizeImage(inputData: rawData)
}

func clipboardImageWrite(data: Data, pasteboardName: String?) {
    let pb = getPasteboard(name: pasteboardName)
    pb.clearContents()
    pb.setData(data, forType: .png)
    outputJSON(["ok": true])
}

func clipboardTextRead(pasteboardName: String?) {
    let pb = getPasteboard(name: pasteboardName)
    let text = pb.string(forType: .string) ?? ""
    outputJSON(["ok": true, "text": text])
}

func clipboardTextWrite(text: String, pasteboardName: String?) {
    let pb = getPasteboard(name: pasteboardName)
    pb.clearContents()
    pb.setString(text, forType: .string)
    outputJSON(["ok": true])
}

func recognizeQR(inputData: Data) {
    let maxBytes = 20 * 1024 * 1024
    if inputData.count > maxBytes {
        outputError("图片大小超限（最大支持 20MiB）")
    }
    if inputData.isEmpty {
        outputError("图片数据为空")
    }

    guard let src = CGImageSourceCreateWithData(inputData as CFData, nil) else {
        outputError("图片数据损坏或格式不受支持")
    }

    guard let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] else {
        outputError("图片数据损坏或格式不受支持")
    }

    let width = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
    let height = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
    if width <= 0 || height <= 0 {
        outputError("图片尺寸无效")
    }

    let pixelCount = Int64(width) * Int64(height)
    if pixelCount > 40_000_000 {
        outputError("图片分辨率超限（最大支持 4000 万像素）")
    }

    guard let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        outputError("图片解码失败，无法识别二维码")
    }

    let request = VNDetectBarcodesRequest()
    request.symbologies = [.qr]
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
        let observations = request.results ?? []
        let values: [String] = observations.compactMap { $0.payloadStringValue }
        outputJSON(["ok": true, "values": values])
    } catch {
        outputError("二维码识别失败")
    }
}

func renderQR(text: String) throws -> Data {
    guard let filter = CIFilter(name: "CIQRCodeGenerator") else {
        throw MediaError(message: "CIQRCodeGenerator unavailable")
    }
    filter.setValue(text.data(using: .utf8), forKey: "inputMessage")
    filter.setValue("M", forKey: "inputCorrectionLevel")
    guard let ciImage = filter.outputImage else {
        throw MediaError(message: "CIQRCodeGenerator output failed")
    }
    let transform = CGAffineTransform(scaleX: 10, y: 10)
    let scaled = ciImage.transformed(by: transform)
    let context = CIContext()
    guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else {
        throw MediaError(message: "createCGImage failed")
    }
    let outData = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(outData as CFMutableData, "public.png" as CFString, 1, nil) else {
        throw MediaError(message: "CGImageDestination failed")
    }
    CGImageDestinationAddImage(dest, cgImage, nil)
    guard CGImageDestinationFinalize(dest) else {
        throw MediaError(message: "finalize failed")
    }
    return outData as Data
}

func renderMultiQR(texts: [String]) throws -> Data {
    guard !texts.isEmpty else {
        throw MediaError(message: "texts array is empty")
    }
    var images: [CGImage] = []
    let context = CIContext()
    for text in texts {
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { continue }
        filter.setValue(text.data(using: .utf8), forKey: "inputMessage")
        guard let ci = filter.outputImage else { continue }
        let scaled = ci.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        if let cg = context.createCGImage(scaled, from: scaled.extent) {
            images.append(cg)
        }
    }
    guard !images.isEmpty else {
        throw MediaError(message: "failed to generate QR images")
    }

    var totalWidth = 40
    var maxHeight = 0
    for img in images {
        totalWidth += img.width + 40
        if img.height > maxHeight {
            maxHeight = img.height
        }
    }
    let height = maxHeight + 60

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: nil, width: totalWidth, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        throw MediaError(message: "CGContext create failed")
    }

    // White background
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: totalWidth, height: height))

    var currentX = 40
    for img in images {
        ctx.draw(img, in: CGRect(x: currentX, y: 30, width: img.width, height: img.height))
        currentX += img.width + 40
    }

    guard let combined = ctx.makeImage() else {
        throw MediaError(message: "makeImage failed")
    }

    let outData = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(outData as CFMutableData, "public.png" as CFString, 1, nil) else {
        throw MediaError(message: "CGImageDestination failed")
    }
    CGImageDestinationAddImage(dest, combined, nil)
    guard CGImageDestinationFinalize(dest) else {
        throw MediaError(message: "finalize failed")
    }
    return outData as Data
}

// CLI argument parsing
let args = Array(CommandLine.arguments.dropFirst())

func getOptValue(flag: String) -> String? {
    if let idx = args.firstIndex(of: flag), idx + 1 < args.count {
        return args[idx + 1]
    }
    return nil
}

let pbName = getOptValue(flag: "--pasteboard-name")

guard let command = args.first else {
    outputError("缺少子命令: normalize | clipboard-image | clipboard-text-read | clipboard-text-write | recognize-qr | render-qr")
}

do {
    switch command {
    case "normalize":
        let raw = readStdinData()
        let imgData = extractImageData(from: raw)
        normalizeImage(inputData: imgData)

    case "clipboard-image":
        clipboardImageRead(pasteboardName: pbName)

    case "clipboard-image-write":
        let raw = readStdinData()
        let imgData = extractImageData(from: raw)
        clipboardImageWrite(data: imgData, pasteboardName: pbName)

    case "clipboard-text-read":
        clipboardTextRead(pasteboardName: pbName)

    case "clipboard-text-write":
        let raw = readStdinData()
        var text = ""
        if let json = try? JSONSerialization.jsonObject(with: raw, options: []) as? [String: Any],
           let t = json["text"] as? String {
            text = t
        } else if let s = String(data: raw, encoding: .utf8) {
            text = s
        }
        clipboardTextWrite(text: text, pasteboardName: pbName)

    case "recognize-qr":
        let raw = readStdinData()
        let imgData = extractImageData(from: raw)
        recognizeQR(inputData: imgData)

    case "render-qr":
        let text = getOptValue(flag: "--text") ?? (args.count > 1 ? args[1] : "https://lexhalo.local")
        let pngData = try renderQR(text: text)
        let b64 = pngData.base64EncodedString()
        outputJSON([
            "ok": true,
            "imageDataUrl": "data:image/png;base64,\(b64)",
            "text": text
        ])

    case "render-multi-qr":
        let raw = readStdinData()
        var texts: [String] = []
        if let json = try? JSONSerialization.jsonObject(with: raw, options: []) as? [String: Any],
           let arr = json["texts"] as? [String] {
            texts = arr
        } else if let arr = try? JSONSerialization.jsonObject(with: raw, options: []) as? [String] {
            texts = arr
        }
        if texts.isEmpty {
            texts = ["https://lexhalo.local/1", "https://lexhalo.local/2"]
        }
        let pngData = try renderMultiQR(texts: texts)
        let b64 = pngData.base64EncodedString()
        outputJSON([
            "ok": true,
            "imageDataUrl": "data:image/png;base64,\(b64)",
            "texts": texts
        ])

    default:
        outputError("未知命令")
    }
} catch {
    outputError("操作异常: \(error.localizedDescription)")
}
