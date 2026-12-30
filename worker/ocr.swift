// Transponder: reads page photos with Apple's Vision framework (the engine behind Live Text).
//   swiftc -O ocr.swift -o ocr && ./ocr page1.heic page2.jpg > pages.json
// Output: [{ "file", "folio", "open", "paras": [String], "check": [String] }]
//   open  = the first paragraph carries on from the page before
//   check = lower-case words no English dictionary knows (possible misreads, shown in the app)
import AppKit
import Foundation
import Vision

struct Line { var text: String; var left: Double; var right: Double; var y: Double; var h: Double }
struct Page: Encodable { var file: String; var folio: String?; var open: Bool; var paras: [String]; var check: [String]; var error: String? }

// ── dictionary ──
let checker = NSSpellChecker.shared
let fileWords: Set<String> = {
  guard let s = try? String(contentsOfFile: "/usr/share/dict/words", encoding: .utf8) else { return [] }
  return Set(s.split(separator: "\n").map { $0.lowercased() })
}()
func known(_ w: String) -> Bool {
  let l = w.lowercased()
  if fileWords.contains(l) { return true }
  for lang in ["en_US", "en_GB"] {
    let r = checker.checkSpelling(of: l, startingAt: 0, language: lang, wrap: false, inSpellDocumentWithTag: 0, wordCount: nil)
    if r.length == 0 { return true }
  }
  return false
}

func sub(_ s: String, _ pattern: String, _ with: String) -> String {
  s.replacingOccurrences(of: pattern, with: with, options: .regularExpression)
}
let straight = { (s: String) in s.replacingOccurrences(of: "’", with: "'").replacingOccurrences(of: "‘", with: "'").replacingOccurrences(of: "“", with: "\"").replacingOccurrences(of: "”", with: "\"") }

// Misreads this engine makes on book type, and dashes it flattens to hyphens.
func tidy(_ input: String) -> String {
  var s = straight(input).replacingOccurrences(of: "ı", with: "i").replacingOccurrences(of: "→", with: "—")
  s = sub(s, #"(?<=\p{L})\s?=(?=\s|\p{L}|$)"#, "—")                  // a dash read as an equals sign
  s = sub(s, #"(?<=[.!?,;])\s\*(?=\s|$)|^\*\s(?=\p{L})"#, "")        // a speck read as an asterisk
  s = sub(s, #"\bT(d|'d)\b"#, "I'd")
  s = sub(s, #"\bT'(ll|m|ve)\b"#, "I'$1")
  s = sub(s, #"\bTe's\b"#, "It's")
  s = sub(s, #"(?<=^|\s)i(?=\s|$)"#, "I")
  s = sub(s, #"\s+[-–—]\s*|(?<=\w)[-–—]\s+"#, "—")
  let joiners = "and|but|or|I|it's|if|in|that|which|who|he|she|we|they|you|the|a|an|yet|not|as|for|to|so|because|um|er|then|when|what|is|was|are"
  s = sub(s, "(?<![-\\w'])([\\w']+)-(?=(?:\(joiners))\\b(?![-']))", "$1—")
  s = sub(s, #"\.\s?\.\s?[.*]+"#, "…")
  s = sub(s, #"[-–]$"#, "—")
  s = sub(s, #"^[•·]\s*"#, "")
  s = sub(s, #"\s{2,}"#, " ")
  return s.trimmingCharacters(in: .whitespaces)
}

// "fort-" + "night" → fortnight; "wine-of-" + "the-country" keeps its hyphen.
func join(_ a: String, _ b: String) -> String {
  guard a.hasSuffix("-"), let last = a.split(separator: " ").last, let first = b.split(separator: " ").first else { return a + " " + b }
  let stem = last.dropLast()
  let l = stem.trimmingCharacters(in: .punctuationCharacters), r = String(first).trimmingCharacters(in: .punctuationCharacters)
  if l.isEmpty || r.isEmpty || r.first!.isUppercase || stem.contains("-") || first.contains("-") { return a + b }
  if !known(l + r) && known(l) && known(r) { return a + b }
  return String(a.dropLast()) + b
}

func key(_ s: String) -> String { s.lowercased().filter { $0.isLetter || $0.isNumber } }

func median(_ v: [Double]) -> Double { let s = v.sorted(); return s.isEmpty ? 0 : s[s.count / 2] }

func paragraphs(_ input: [Line]) -> (folio: String?, open: Bool, paras: [String]) {
  var lines: [Line] = [], folio: String? = nil
  for l in input.sorted(by: { $0.y > $1.y }) {          // top to bottom by each line's left end
    let t = l.text.trimmingCharacters(in: .whitespaces)
    if t.range(of: #"^[\[\(—–-]?\s*\d{1,4}\s*[\]\)—–-]?$"#, options: .regularExpression) != nil { folio = t.filter { $0.isNumber }; continue }
    if (l.right < 0.12 || l.left > 0.88) && l.right - l.left < 0.12 { continue }          // slivers of the facing page
    if let p = lines.last, key(p.text) == key(t), abs(p.y - l.y) < max(p.h, l.h) { continue }   // the same line, seen twice
    lines.append(l)
  }
  // a running head: a short line of capitals at the very top
  if lines.count > 4, let f = lines.first, f.text.count < 45, f.text == f.text.uppercased(), f.text.contains(where: { $0.isLetter }), f.right - f.left < 0.6 { lines.removeFirst() }
  guard !lines.isEmpty else { return (folio, false, []) }

  let right = median(lines.map { $0.right }), step = 0.009
  var indented = [Bool](repeating: false, count: lines.count)
  for i in lines.indices {
    let x = lines[i].left
    let next = i + 1 < lines.count ? lines[i + 1].left : nil
    if i == 0 { indented[i] = next != nil && x - next! > step * 1.3; continue }
    let d = x - lines[i - 1].left
    if d > step { indented[i] = true }
    else if indented[i - 1] && abs(d) <= step { indented[i] = next == nil || x - next! > step * 0.6 }
  }
  var paras: [String] = []
  for i in lines.indices {
    let endedShort = i > 0 && lines[i - 1].right < right - 0.09
    let prevStops = i > 0 && lines[i - 1].text.range(of: #"[.!?…:'")\]—*]$"#, options: .regularExpression) != nil
    if i == 0 || (indented[i] && !lines[i - 1].text.hasSuffix("-")) || (endedShort && (prevStops || lines[i].text.first(where: { $0.isLetter })?.isUppercase == true)) { paras.append(lines[i].text) }
    else { paras[paras.count - 1] = join(paras[paras.count - 1], lines[i].text) }
  }
  return (folio, !indented[0], paras.map(tidy).filter { !$0.isEmpty })
}

func doubtful(_ paras: [String]) -> [String] {
  var out: [String] = []
  for p in paras {
    for raw in p.split(whereSeparator: { " —-/…".contains($0) }) {
      let w = raw.trimmingCharacters(in: CharacterSet.letters.inverted)
      if w.count < 3 || w.first!.isUppercase || w.contains("'") || w.contains(where: { !$0.isLetter }) { continue }
      if !known(w) && !out.contains(w) { out.append(w) }
    }
  }
  return out
}

func read(_ path: String) async -> [Page] {
  let name = (path as NSString).lastPathComponent
  do {
    var r = RecognizeTextRequest()
    r.recognitionLevel = .accurate
    r.usesLanguageCorrection = true
    let obs = try await r.perform(on: URL(fileURLWithPath: path))
    let lines: [Line] = obs.compactMap { o in
      guard let c = o.topCandidates(1).first, c.confidence > 0.3 else { return nil }
      let left = (o.topLeft.x + o.bottomLeft.x) / 2, rt = (o.topRight.x + o.bottomRight.x) / 2
      let h = abs(o.topLeft.y - o.bottomLeft.y)
      return Line(text: c.string, left: left, right: rt, y: (o.topLeft.y + o.bottomLeft.y) / 2, h: h)
    }
    // An open book in one photo: find a gutter that (almost) no line crosses, then read left page, right page.
    var groups = [lines]
    for g in stride(from: 0.38, through: 0.62, by: 0.02) {
      let l = lines.filter { $0.right <= g + 0.02 }, r = lines.filter { $0.left >= g - 0.02 }
      if l.count >= 6 && r.count >= 6 && Double(l.count + r.count) >= 0.92 * Double(lines.count) { groups = [l, r]; break }
    }
    return groups.map { g in
      let p = paragraphs(g)
      return Page(file: name, folio: p.folio, open: p.open, paras: p.paras, check: doubtful(p.paras), error: nil)
    }
  } catch {
    return [Page(file: name, folio: nil, open: false, paras: [], check: [], error: "\(error)")]
  }
}

let sem = DispatchSemaphore(value: 0)
Task.detached {
  var pages: [Page] = []
  for p in CommandLine.arguments.dropFirst() { pages += await read(p) }
  let enc = JSONEncoder(); enc.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes]
  FileHandle.standardOutput.write(try! enc.encode(pages))
  sem.signal()
}
sem.wait()
