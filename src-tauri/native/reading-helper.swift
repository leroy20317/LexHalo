import AVFoundation
import Foundation
import NaturalLanguage

struct HelperError: Error, LocalizedError {
    let code: String
    let message: String
    var errorDescription: String? { "\(code): \(message)" }
}

func outputJson(_ object: Any) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8)
    else {
        fputs("{\"ok\":false,\"error\":\"json_encode\"}\n", stderr)
        exit(2)
    }
    FileHandle.standardOutput.write(Data((text + "\n").utf8))
}

func isAmbiguousLatinText(_ text: String) -> Bool {
    let letters = text.filter { $0.isLetter }
    if letters.isEmpty { return true }
    let isAllLatin = letters.allSatisfy { ("a"..."z").contains($0) || ("A"..."Z").contains($0) }
    if isAllLatin {
        let words = text.split(whereSeparator: { !$0.isLetter })
        // If single short word less than 4 letters, like 'abc', 'xyz', 'foo'
        if words.count <= 1 && letters.count < 4 {
            let commonShortWords: Set<String> = [
                "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was", "one", "our", "out", "day", "get", "has", "him", "his", "how", "man", "new", "now", "old", "see", "two", "way", "who", "boy", "did", "its", "let", "put", "say", "she", "too", "use",
                "der", "die", "das", "und", "ist", "ein", "mit", "den", "dem", "von",
                "les", "des", "une", "est", "pas", "que", "qui", "dans", "pour", "sur",
                "los", "las", "una", "del", "con", "por", "para", "como", "pero", "sus"
            ]
            let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !commonShortWords.contains(lower) {
                return true
            }
        }
    }
    return false
}

func detectLanguageFromStdin() {
    let maxBytes = 65536
    let inputData = FileHandle.standardInput.readData(ofLength: maxBytes)
    guard let text = String(data: inputData, encoding: .utf8) else {
        outputJson(["language": NSNull(), "confidence": 0.0])
        return
    }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.count < 2 || isAmbiguousLatinText(trimmed) {
        outputJson(["language": NSNull(), "confidence": 0.0])
        return
    }

    let recognizer = NLLanguageRecognizer()
    recognizer.processString(trimmed)
    guard let dominant = recognizer.dominantLanguage else {
        outputJson(["language": NSNull(), "confidence": 0.0])
        return
    }

    let hypotheses = recognizer.languageHypotheses(withMaximum: 2)
    let confidence = hypotheses[dominant] ?? 0.0

    // Filter out low confidence detections
    let raw = dominant.rawValue
    if confidence < 0.40 {
        outputJson(["language": NSNull(), "confidence": 0.0])
    } else {
        outputJson(["language": raw, "confidence": confidence])
    }
}

func listVoices() {
    let voices = AVSpeechSynthesisVoice.speechVoices()
    let list: [[String: String]] = voices.map { voice in
        [
            "id": voice.identifier,
            "name": voice.name,
            "language": voice.language,
        ]
    }
    outputJson(list)
}

func main() {
    let args = CommandLine.arguments
    if args.count > 1 {
        let command = args[1]
        switch command {
        case "detect-language":
            detectLanguageFromStdin()
        case "list-voices":
            listVoices()
        default:
            fputs("Usage: reading-helper [detect-language|list-voices]\n", stderr)
            exit(1)
        }
    } else {
        detectLanguageFromStdin()
    }
}

main()
