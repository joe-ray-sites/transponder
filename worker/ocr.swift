// Transponder: reads page photos with Apple's Vision framework (the engine behind Live Text).
//   swiftc -O ocr.swift -o ocr && ./ocr page1.heic page2.jpg > pages.json
// A photo of a page is seldom only that page. So: find the column of type, leave out everything beside it (the facing page, the page being
// turned, a thumb), straighten what is left, read it four ways, and let the readings vote on every word.
// Output: [{ "file", "folio", "open", "paras": [String], "check": [String], "lines": [{ "text", "others", "image" }] }]
//   open  = the first paragraph carries on from the page before
//   lines = each line as chosen, what other readings made of it, and (with TP_WORK=folder) a picture of it, for review.py
//   check = lower-case words no English dictionary knows (possible misreads, shown in the app)
import AppKit
import Foundation
import ImageIO
import Vision

struct Word { var text: String; var left: Double; var right: Double }
struct Line {
  var text: String; var left: Double; var right: Double; var yl: Double; var yr: Double; var h: Double; var words: [Word]; var turn = 0
  var y: Double { (yl + yr) / 2 }; var mid: Double { (left + right) / 2 }; var width: Double { right - left }
}
struct Seen: Encodable { var text: String; var others: [String]; var witness: String? = nil; var image: String? }   // witness: what Apple's other, quicker reader made of it
struct Missed: Encodable { var after: String; var before: String; var image: String }        // print where nothing was read, between these two lines
struct Page: Encodable { var file: String; var folio: String?; var open: Bool; var paras: [String]; var check: [String]; var lines: [Seen]; var missed: [Missed] = []; var error: String? }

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
  s = sub(s, #"—[\s—]*—"#, "—")
  s = sub(s, #"—\s+"#, "—")
  s = sub(s, #"(?<=^|[\s(])(e\.g|eg\.|i\.e|ie\.)(?=\s)"#, "$1.")
  s = s.replacingOccurrences(of: "eg..", with: "e.g.").replacingOccurrences(of: "ie..", with: "i.e.")
  s = sub(s, #"(?i)\b(anglo|semi|non|anti|neo|pseudo|quasi)—(?=\p{L})"#, "$1-")       // never stand alone, so that was a hyphen
  s = sub(s, #"(?<=\p{L})—(centred|centered|minded)\b"#, "-$1")
  s = sub(s, #"^[•·]\s*"#, "")
  s = sub(s, #"\s{2,}"#, " ")
  return s.trimmingCharacters(in: .whitespaces)
}

// "fort-" + "night" → fortnight; "wine-of-" + "the-country" keeps its hyphen; "if we had time-" + "unpressured time" keeps it too.
func join(_ a: String, _ b: String) -> String {
  let long = a.hasSuffix("—")
  guard a.hasSuffix("-") || long, let last = a.split(separator: " ").last, let first = b.split(separator: " ").first else { return a + (long ? "" : " ") + b }
  let bits = last.dropLast().split(whereSeparator: { "-—".contains($0) }), next = first.split(whereSeparator: { "-—".contains($0) })
  let l = (bits.last.map(String.init) ?? "").trimmingCharacters(in: .punctuationCharacters), r = (next.first.map(String.init) ?? "").trimmingCharacters(in: .punctuationCharacters)
  if l.isEmpty || r.isEmpty || r.first!.isUppercase || (long && !(known(l + r) && l.count + r.count > 5)) { return a + b }
  if !known(l + r) && known(l) && (known(r) || l.count > 3) { return a + b }
  return String(a.dropLast()) + b
}

func median(_ v: [Double]) -> Double { let s = v.sorted(); return s.isEmpty ? 0 : s[s.count / 2] }

// Lines of one straightened page (left edge at 0, right edge at 1) -> paragraphs.
func paragraphs(_ input: [Line]) -> (folio: String?, open: Bool, paras: [String]) {
  var lines: [Line] = [], folio: String? = nil
  let number = #"^[\[\(—–-]?\s*(?=.*\d)[\dIlO]{1,4}\s*[\]\)—–-]?$"#
  for (i, l) in input.enumerated() {
    let t = l.text.trimmingCharacters(in: .whitespaces)
    if (i < 3 || i >= input.count - 2) && t.range(of: number, options: .regularExpression) != nil { folio = t.replacingOccurrences(of: "[Il]", with: "1", options: .regularExpression).replacingOccurrences(of: "O", with: "0").filter { $0.isNumber }; continue }
    lines.append(l)
  }
  // a running head: a short line of capitals at the very top, with or without the page number
  if lines.count > 4, let f = lines.first {
    let words = f.text.split(separator: " ").filter { !$0.allSatisfy { $0.isNumber } }.joined(separator: " ")
    let letters = words.filter { $0.isLetter }, capitals = letters.filter { $0.isUppercase }.count      // a head cut off by the photo's edge is misread in part
    if words.count < 45, capitals == letters.count || (words != f.text && capitals * 10 >= letters.count * 6), words.contains(where: { $0.isLetter }), f.width < 0.75 {
      if let n = f.text.split(separator: " ").first(where: { $0.count < 5 && $0.allSatisfy { $0.isNumber } }) { folio = String(n) }
      lines.removeFirst()
    }
  }
  guard !lines.isEmpty else { return (folio, false, []) }

  let right = median(lines.map { $0.right }), step = 0.016
  let gaps = zip(lines, lines.dropFirst()).map { $0.y - $1.y }, pitch = median(gaps)
  // where unindented lines start, around here (a letter quoted in the text may sit further in than the rest)
  func margin(_ i: Int) -> Double {
    let near = lines[max(0, i - 6)...min(lines.count - 1, i + 6)].map { $0.left }.sorted()
    return near[near.count / 4]
  }
  let indented = lines.indices.map { lines[$0].left - margin($0) > step }
  var paras: [String] = []
  for i in lines.indices {
    if i > 0 {
      let before = lines[i - 1]
      let stops = before.text.range(of: #"[.!?…:'")\]—*]$"#, options: .regularExpression) != nil
      let endedShort = before.right < right - 0.1, capital = lines[i].text.first(where: { $0.isLetter })?.isUppercase == true
      let space = gaps[i - 1] > pitch * 1.5, indent = indented[i] && (!indented[i - 1] || abs(lines[i].left - before.left) > step || endedShort)
      let item = lines[i].text.range(of: #"^\(?([a-z]|\d{1,2}|[ivx]{1,4})[.)]\s"#, options: .regularExpression) != nil         // a. b. c.
      if before.text.hasSuffix("-") || !((indent && (stops || endedShort || space)) || (space && (stops || endedShort)) || (endedShort && (stops || capital || item)) || (item && stops)) { paras[paras.count - 1] = join(paras[paras.count - 1], lines[i].text); continue }
    }
    paras.append(lines[i].text)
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

// ── the photo ──

struct Gray { var px: [UInt8]; var w: Int; var h: Int }
func gray(_ im: CGImage) -> Gray {
  var g = Gray(px: [UInt8](repeating: 0, count: im.width * im.height), w: im.width, h: im.height)
  g.px.withUnsafeMutableBytes { p in
    CGContext(data: p.baseAddress, width: im.width, height: im.height, bitsPerComponent: 8, bytesPerRow: im.width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)!
      .draw(im, in: CGRect(x: 0, y: 0, width: im.width, height: im.height))
  }
  return g
}
func image(_ g: Gray) -> CGImage {                   // owns its pixels: an image made from a context over `g.px` outlives them, and crashes
  CGImage(width: g.w, height: g.h, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: g.w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: 0),
          provider: CGDataProvider(data: Data(g.px) as CFData)!, decode: nil, shouldInterpolate: true, intent: .defaultIntent)!
}
func photo(_ path: String) -> CGImage? {             // upright, whatever way up the camera was
  guard let s = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
  return CGImageSourceCreateThumbnailAtIndex(s, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 5000] as CFDictionary)
}

/// Which way a line runs: 0 as it should, 1 up the photo, 2 upside down, 3 down it.
func quarter(_ dx: Double, _ dy: Double) -> Int { abs(dx) >= abs(dy) ? (dx >= 0 ? 0 : 2) : (dy > 0 ? 1 : 3) }
func turned(_ im: CGImage, _ quarters: Int) -> CGImage {             // clockwise
  let side = quarters % 2 == 1, w = side ? im.height : im.width, h = side ? im.width : im.height
  let c = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
  c.translateBy(x: Double(w) / 2, y: Double(h) / 2); c.rotate(by: -Double(quarters) * .pi / 2)
  c.draw(im, in: CGRect(x: -Double(im.width) / 2, y: -Double(im.height) / 2, width: Double(im.width), height: Double(im.height)))
  return c.makeImage()!
}

func scan(_ im: CGImage, corrected: Bool = true, quick: Bool = false) async throws -> [Line] {
  var r = RecognizeTextRequest()
  r.recognitionLevel = quick ? .fast : .accurate
  if quick { r.minimumTextHeightFraction = 0 }                       // or it passes over anything under 1/32 of the page
  r.usesLanguageCorrection = corrected
  return try await r.perform(on: im).compactMap { o in
    guard let c = o.topCandidates(1).first, quick || c.confidence > 0.25 else { return nil }
    let words: [Word] = c.string.split(separator: " ").compactMap { w in
      guard let b = c.boundingBox(for: w.startIndex..<w.endIndex) else { return nil }
      return Word(text: String(w), left: (b.topLeft.x + b.bottomLeft.x) / 2, right: (b.topRight.x + b.bottomRight.x) / 2)
    }
    return Line(text: quick ? c.string : words.map { $0.text }.joined(separator: " "),      // the quick reader gives no places for words
                left: (o.topLeft.x + o.bottomLeft.x) / 2, right: (o.topRight.x + o.bottomRight.x) / 2,
                yl: (o.topLeft.y + o.bottomLeft.y) / 2, yr: (o.topRight.y + o.bottomRight.y) / 2, h: abs(o.topLeft.y - o.bottomLeft.y), words: words,
                turn: quarter(Double(o.topRight.x - o.topLeft.x) * Double(im.width), Double(o.topRight.y - o.topLeft.y) * Double(im.height)))
  }
}

// ── the column of type ──

typealias Curve = [Double]
func value(_ c: Curve, _ x: Double) -> Double { c.reversed().reduce(0) { $0 * x + $1 } }
func fit(_ p: [(Double, Double)], _ degree: Int) -> Curve { solve(p.map { q in ((0...degree).map { pow(q.0, Double($0)) }, q.1, 1) }) }
func solve(_ rows: [(x: [Double], y: Double, weight: Double)]) -> [Double] {      // least squares
  guard let n = rows.first?.x.count else { return [] }
  var a = [[Double]](repeating: [Double](repeating: 0, count: n + 1), count: n)
  for r in rows { for i in 0..<n { for j in 0..<n { a[i][j] += r.weight * r.x[i] * r.x[j] }; a[i][n] += r.weight * r.x[i] * r.y } }
  for i in 0..<n {
    a[i][i] += 1e-9
    a.swapAt(i, (i..<n).max { abs(a[$0][i]) < abs(a[$1][i]) }!)
    for r in 0..<n where r != i { let f = a[r][i] / a[i][i]; for c in i...n { a[r][c] -= f * a[i][c] } }
  }
  return (0..<n).map { a[$0][n] / a[$0][$0] }
}
/// The edge the type is set to. Lines that start or stop short of it (indents, last lines) are let go a few at a time.
func edge(_ p: [(Double, Double)], _ side: Double) -> Curve {
  var q = p, c = fit(p, p.count > 12 ? 2 : p.count > 3 ? 1 : 0)
  for _ in 0..<8 {
    let keep = q.filter { side * ($0.1 - value(c, $0.0)) < 0.012 }
    if keep.count < 5 || keep.count == q.count { break }
    q = keep; c = fit(q, q.count > 12 ? 2 : 1)
  }
  return c
}

struct Column {
  var left: Curve, right: Curve, slope: Curve, top: Double, bottom: Double, lines: [Line]
  var middleY: Double { (top + bottom) / 2 }
  var middle: Double { (value(left, (top + bottom) / 2) + value(right, (top + bottom) / 2)) / 2 }
  func holds(_ l: Line) -> Bool { l.mid > value(left, l.y) - 0.01 && l.mid < value(right, l.y) + 0.005 }
}

/// Two pages lying flat are sometimes read straight across. Cut such lines at the gutter.
func cutAtGutter(_ lines: [Line]) -> [Line] {
  for g in stride(from: 0.35, through: 0.65, by: 0.01) {
    let left = lines.filter { $0.right < g + 0.01 && $0.width > 0.2 }, right = lines.filter { $0.left > g - 0.01 && $0.width > 0.2 }
    let across = lines.filter { $0.left < g - 0.1 && $0.right > g + 0.1 }
    guard left.count >= 5, right.count >= 5, across.count <= min(left.count, right.count) else { continue }
    return lines.flatMap { l -> [Line] in
      guard l.left < g - 0.1, l.right > g + 0.1 else { return [l] }
      return [l.words.filter { ($0.left + $0.right) / 2 < g }, l.words.filter { ($0.left + $0.right) / 2 >= g }].compactMap { part(l, $0) }
    }
  }
  return lines
}
func part(_ l: Line, _ words: [Word]) -> Line? {
  guard let a = words.first, let b = words.last else { return nil }
  var p = l
  let y = { (x: Double) in l.yl + (l.yr - l.yl) * (x - l.left) / max(0.001, l.width) }
  p.text = words.map { $0.text }.joined(separator: " "); p.words = words; p.left = a.left; p.right = b.right; p.yl = y(a.left); p.yr = y(b.right)
  return p
}

func columns(_ seen: [Line]) -> [Column] {
  var rest = seen, found: [Column] = []
  let widest = seen.map { $0.width }.max() ?? 0
  while let lead = rest.max(by: { $0.width < $1.width }), lead.width > widest * 0.5 {
    let full = rest.filter { $0.width > lead.width * 0.6 && abs($0.mid - lead.mid) < max(0.12, lead.width * 0.25) }
    if full.count < 5 { if found.isEmpty { return [] }; break }
    var c = Column(left: edge(full.map { ($0.y, $0.left) }, 1), right: edge(full.map { ($0.y, $0.right) }, -1), slope: fit(full.map { ($0.y, ($0.yr - $0.yl) / $0.width) }, 1), top: 0, bottom: 0, lines: [])
    // Far above and below the lines it was measured from, a curve runs wild. Judge lines there by the nearest measured place.
    let hi = full.map { $0.y }.max()!, lo = full.map { $0.y }.min()!
    c.lines = rest.filter { l in var k = l; let y = min(max(l.y, lo), hi); k.yl = y; k.yr = y; return c.holds(k) }
    let cut = full.filter { $0.right > 0.985 || $0.left < 0.015 }.count
    c.top = min(1, c.lines.map { max($0.yl, $0.yr) + $0.h }.max()! + 0.015)
    c.bottom = max(0, c.lines.map { min($0.yl, $0.yr) - $0.h }.min()! - 0.015)
    rest.removeAll { l in c.lines.contains { $0.y == l.y && $0.left == l.left } || full.contains { $0.y == l.y && $0.left == l.left } }
    if found.isEmpty || Double(cut) < 0.4 * Double(full.count) { found.append(c) }      // a facing page that runs off the photo isn't being read
  }
  return found.filter { $0.top - $0.bottom > 0.02 && value($0.right, $0.middleY) - value($0.left, $0.middleY) > 0.05 }.sorted { $0.middle < $1.middle }
}

let OUTER = (left: 0.03, right: 0.02)                // how much beyond the type is kept, as a share of its width
/// The column on its own: edges upright, lines level, nothing beside it.
func flatten(_ g: Gray, _ c: Column, width W: Int) -> Gray {
  let y = { (v: Double) in c.top - (c.top - c.bottom) * v }
  let span = value(c.right, (c.top + c.bottom) / 2) - value(c.left, (c.top + c.bottom) / 2)
  let H = Int(Double(W) * (c.top - c.bottom) * Double(g.h) / (span * (1 + OUTER.left + OUTER.right) * Double(g.w)))
  var o = Gray(px: [UInt8](repeating: 235, count: W * H), w: W, h: H)
  let hi = c.lines.map { $0.y }.max()!, lo = c.lines.map { $0.y }.min()!
  for j in 0..<H {
    let yy = y((Double(j) + 0.5) / Double(H)), at = min(max(yy, lo), hi)
    let l = value(c.left, at), r = value(c.right, at), a = l - OUTER.left * (r - l), b = r + OUTER.right * (r - l), m = value(c.slope, at)
    for i in 0..<W {
      let x = a + (b - a) * (Double(i) + 0.5) / Double(W)
      let sx = x * Double(g.w) - 0.5, sy = (1 - yy - m * (x - (a + b) / 2)) * Double(g.h) - 0.5
      if sx < 0 || sy < 0 || sx >= Double(g.w - 1) || sy >= Double(g.h - 1) { continue }
      let ix = Int(sx), iy = Int(sy), fx = sx - Double(ix), fy = sy - Double(iy), k = iy * g.w + ix
      o.px[j * W + i] = UInt8((Double(g.px[k]) * (1 - fx) + Double(g.px[k + 1]) * fx) * (1 - fy) + (Double(g.px[k + g.w]) * (1 - fx) + Double(g.px[k + g.w + 1]) * fx) * fy)
    }
  }
  return o
}
/// Near the spine a page curls, and its lines with it. Follow the lines across the page, a strip at a time, and lay them level.
/// Returns how far down (in pixels) each place has slipped from where its line begins.
func curl(_ g: Gray, pitch: Double) -> ((Double, Double) -> Double)? {
  let tall = pitch * Double(g.h), N = 30, wide = Double(g.w) * 0.95 / Double(N), x0 = Double(g.w) * 0.025, reach = max(2, Int(tall * 0.22)), half = Int(tall * 2.2), step = max(1, Int(tall / 40))
  guard tall > 20, half * 3 < g.h else { return nil }
  // how dark each row of each strip is, against the paper around it
  let ink: [[Float]] = (0..<N).map { n in
    let a = Int(x0 + wide * Double(n)), b = Int(x0 + wide * Double(n + 1))
    let raw = (0..<g.h).map { y in Float(stride(from: a, to: b, by: 2).reduce(0) { $0 + 255 - Int(g.px[y * g.w + $1]) }) }
    var sum: [Float] = [0]; for v in raw { sum.append(sum.last! + v) }
    let r = Int(tall)
    return raw.indices.map { y in let l = max(0, y - r), h = min(g.h, y + r); return raw[y] - (sum[h] - sum[l]) / Float(h - l) }
  }
  let terms = { (x: Double, y: Double) -> [Double] in (1...4).flatMap { i in (0...2).map { j in pow(x, Double(i)) * pow(y, Double(j)) } } }
  var rows: [(x: [Double], y: Double, weight: Double)] = []
  for c in stride(from: half + reach, to: g.h - half - reach, by: Int(tall * 1.5)) {
    for n in 0..<(N - 1) {
      var best: (Float, Int) = (0, 0), own: Float = 0, its: Float = 0
      for y in stride(from: c - half, to: c + half, by: step) { own += ink[n][y] * ink[n][y]; its += ink[n + 1][y] * ink[n + 1][y] }
      for d in -reach...reach {
        var v: Float = 0
        for y in stride(from: c - half, to: c + half, by: step) { v += ink[n][y] * ink[n + 1][y + d] }
        if v > best.0 { best = (v, d) }
      }
      let match = Double(best.0) / Double(max(1, (own * its).squareRoot()))
      if match < 0.5 || abs(best.1) == reach { continue }
      let y = Double(c) / Double(g.h), a = terms((Double(n) + 0.5) / Double(N), y), b = terms((Double(n) + 1.5) / Double(N), y)
      rows.append((zip(b, a).map { $0 - $1 }, Double(best.1), match))
    }
  }
  guard rows.count > 60 else { return nil }
  var k = solve(rows)
  for _ in 0..<3 { k = solve(rows.map { r in let off = abs(zip(r.x, k).map { $0 * $1 }.reduce(0, +) - r.y); return (r.x, r.y, r.weight / (1 + off * off / 4)) }) }
  return { x, y in zip(terms((x - x0) / (wide * Double(N)), y / Double(g.h)), k).map { $0 * $1 }.reduce(0, +) }
}
func level(_ g: Gray, _ slip: (Double, Double) -> Double) -> Gray {
  var o = Gray(px: [UInt8](repeating: 235, count: g.w * g.h), w: g.w, h: g.h)
  for i in stride(from: 0, to: g.w, by: 4) {
    for j in stride(from: 0, to: g.h, by: 16) {              // the slip changes slowly: work it out on a grid
      let a = slip(Double(i), Double(j)), b = slip(Double(i), Double(j + 16))
      for y in j..<min(g.h, j + 16) {
        let sy = Double(y) + a + (b - a) * Double(y - j) / 16, iy = Int(sy.rounded(.down)), f = sy - Double(iy)
        if iy < 0 || iy + 1 >= g.h { continue }
        for x in i..<min(g.w, i + 4) { o.px[y * g.w + x] = UInt8(Double(g.px[iy * g.w + x]) * (1 - f) + Double(g.px[(iy + 1) * g.w + x]) * f) }
      }
    }
  }
  return o
}
/// The same page as if it were evenly lit: each place is judged against the brightest paper around it.
func even(_ g: Gray) -> Gray {
  let s = 40, W = g.w / s + 1, H = g.h / s + 1
  var paper = [Double](repeating: 255, count: W * H)
  for j in 0..<H { for i in 0..<W {
    var v: [UInt8] = []
    for y in stride(from: max(0, j * s - s), to: min(g.h, j * s + s), by: 5) { for x in stride(from: max(0, i * s - s), to: min(g.w, i * s + s), by: 5) { v.append(g.px[y * g.w + x]) } }
    v.sort(); paper[j * W + i] = max(40, Double(v.isEmpty ? 255 : v[v.count * 9 / 10]))
  } }
  var o = g
  for y in 0..<g.h { for x in 0..<g.w {
    let i = min(W - 2, x / s), j = min(H - 2, y / s), fx = Double(x - i * s) / Double(s), fy = Double(y - j * s) / Double(s), k = j * W + i
    let p = (paper[k] * (1 - fx) + paper[k + 1] * fx) * (1 - fy) + (paper[k + W] * (1 - fx) + paper[k + W + 1] * fx) * fy
    o.px[y * g.w + x] = UInt8(min(255, max(0, (Double(g.px[y * g.w + x]) / p - 0.15) * 290)))
  } }
  return o
}
func shrunk(_ g: Gray, to w: Int) -> Gray {
  let h = g.h * w / g.w
  var o = Gray(px: [UInt8](repeating: 0, count: w * h), w: w, h: h)
  o.px.withUnsafeMutableBytes { p in
    let c = CGContext(data: p.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)!
    c.interpolationQuality = .high; c.draw(image(g), in: CGRect(x: 0, y: 0, width: w, height: h))
  }
  return o
}
// ── several readings, one text ──

/// Pair up two lists of words: [(x, y)] says that stretch `y` of `b` stands where stretch `x` of `a` does.
func pairs(_ a: [String], _ b: [String]) -> [(Range<Int>, Range<Int>)] {
  let ka = a.map(bare), kb = b.map(bare)
  var n = [[Int]](repeating: [Int](repeating: 0, count: b.count + 1), count: a.count + 1)
  for i in stride(from: a.count - 1, through: 0, by: -1) { for j in stride(from: b.count - 1, through: 0, by: -1) { n[i][j] = ka[i] == kb[j] ? n[i + 1][j + 1] + 1 : max(n[i + 1][j], n[i][j + 1]) } }
  var out: [(Range<Int>, Range<Int>)] = [], i = 0, j = 0, i0 = 0, j0 = 0
  func flush() { if i > i0 || j > j0 { out.append((i0..<i, j0..<j)) } }
  while i < a.count && j < b.count {
    if ka[i] == kb[j] { flush(); out.append((i..<(i + 1), j..<(j + 1))); i += 1; j += 1; i0 = i; j0 = j }
    else if n[i + 1][j] >= n[i][j + 1] { i += 1 } else { j += 1 }
  }
  i = a.count; j = b.count; flush()
  return out
}
func bare(_ s: String) -> String { straight(s).lowercased().filter { $0.isLetter || $0.isNumber } }
func sound(_ s: String) -> Double {                     // how much of it is real words
  let w = s.split(whereSeparator: { " —–-/…".contains($0) }).map { String($0).trimmingCharacters(in: .punctuationCharacters) }.filter { !$0.isEmpty }
  guard !w.isEmpty else { return 0.5 }
  return w.map { x in
    if x.allSatisfy({ $0.isNumber }) { return 0.5 }
    if x.contains(where: { $0.isNumber }) { return 0 }
    if x.count == 1 && !"aAIO".contains(x) { return 0.2 }
    return known(straight(x)) ? 1.0 : x.first!.isUppercase ? 0.6 : 0
  }.reduce(0, +) / Double(w.count)
}

/// One line as several readings saw it -> the words most of them agree on, leaning towards real words.
func vote(_ seen: [(line: Line, weight: Double)]) -> (Line, [String]) {
  func support(_ i: Int) -> Double {
    let mine = Set(seen[i].line.text.split(separator: " ").map { bare(String($0)) })
    return sound(seen[i].line.text) * 2 + seen[i].weight + seen.indices.filter { $0 != i }.map { k in
      let w = seen[k].line.text.split(separator: " ").map { bare(String($0)) }; return Double(w.filter(mine.contains).count) / Double(max(1, max(w.count, mine.count))) }.reduce(0, +)
  }
  let lead = seen.indices.max { support($0) < support($1) }!
  // Readings miss words, above all where the page curves away, far oftener than they invent them. So a real word that only one
  // of them saw goes in, if it stands where the others saw nothing.
  var words = seen[lead].line.words
  for (k, s) in seen.enumerated() where k != lead {
    for w in s.line.words where sound(w.text) == 1 && w.left > 0.015 && w.right < 0.995 && bare(w.text).count > 0 {
      if words.contains(where: { min($0.right, w.right) - max($0.left, w.left) > 0.35 * min($0.right - $0.left, w.right - w.left) }) { continue }
      let at = words.firstIndex { $0.left > w.left } ?? words.count
      if at > 0 && bare(words[at - 1].text) == bare(w.text) || at < words.count && bare(words[at].text) == bare(w.text) { continue }
      words.insert(w, at: at)
    }
  }
  let base = words.map { $0.text }
  var slots: [Int: [(text: String, votes: Double, end: Int)]] = [:]           // start of a stretch of words -> what each reading has there
  func add(_ at: Range<Int>, _ text: String, _ v: Double) {
    if let k = slots[at.lowerBound]?.firstIndex(where: { $0.text == text && $0.end == at.upperBound }) { slots[at.lowerBound]![k].votes += v }
    else { slots[at.lowerBound, default: []].append((text, v, at.upperBound)) }
  }
  for (k, s) in seen.enumerated() where k != lead {
    let theirs = s.line.words
    for (at, w) in pairs(base, theirs.map { $0.text }) where !at.isEmpty && !w.isEmpty { add(at, theirs[w].map { $0.text }.joined(separator: " "), s.weight) }
  }
  var out: [String] = [], i = 0
  while i < base.count {
    let options = slots[i] ?? [], end = max(i + 1, options.map { $0.end }.max() ?? 0), stretch = base[i..<min(end, base.count)].joined(separator: " ")
    var tally: [String: Double] = [stretch: seen[lead].weight]
    for o in options where o.end == end || o.end == i + 1 { tally[o.end == end ? o.text : ([o.text] + base[min(i + 1, base.count)..<min(end, base.count)]).joined(separator: " "), default: 0] += o.votes }
    for (t, v) in tally where t.contains("—") {                                // a dash between words is easily missed, hardly ever made up
      if tally.contains(where: { $0.key != t && !$0.key.contains("—") && bare($0.key) == bare(t) && !$0.key.contains("-") }) { tally[t] = v + 3 }
    }
    let best = tally.max { a, b in (a.value + sound(a.key) * 2.3, a.key) < (b.value + sound(b.key) * 2.3, b.key) }!.key
    if !best.isEmpty { out.append(best) }
    i = end
  }
  var line = seen[lead].line
  line.text = out.joined(separator: " "); line.words = words
  line.left = min(line.left, words.first?.left ?? 1); line.right = max(line.right, words.last?.right ?? 0)
  var others: [String] = []
  for s in seen where s.line.text != line.text && !others.contains(s.line.text) { others.append(s.line.text) }
  let plain = { (t: String) in t.replacingOccurrences(of: "—", with: " ").split(separator: " ").map { bare(String($0)) }.filter { !$0.isEmpty } }
  return (line, others.filter { plain($0) != plain(line.text) })
}

func combine(_ readings: [(lines: [Line], weight: Double)], again: (Double, Double) async throws -> [Line]) async throws -> [(Line, [String])] {
  var rows: [[(line: Line, weight: Double, which: Int)]] = []
  let pitch = readings.map { r in median(zip(r.lines.sorted { $0.y > $1.y }, r.lines.sorted { $0.y > $1.y }.dropFirst()).map { $0.y - $1.y }) }.filter { $0 > 0 }.min() ?? 0.025
  func place(_ l: Line, _ w: Double, _ which: Int) {
    if l.text.isEmpty || l.text == DROP { return }
    let at = rows.indices.filter { k in
      let r = rows[k], first = r[0].line
      if abs(first.y - l.y) >= pitch * 0.45 || min(first.right, l.right) - max(first.left, l.left) <= -0.01 { return false }
      // Nor can one reading see two lines in one place: where a page curves, a short line sits almost level with the one above it.
      return !r.contains { $0.which == which && min($0.line.right, l.right) - max($0.line.left, l.left) > 0.02 }
    }.min { abs(rows[$0][0].line.y - l.y) < abs(rows[$1][0].line.y - l.y) }
    if let k = at { rows[k].append((l, w, which)) }
    else { rows.append([(l, w, which)]) }
  }
  for (k, r) in readings.enumerated() { for l in r.lines { place(l, r.weight, k) } }
  rows.sort { $0[0].line.y > $1[0].line.y }
  if ProcessInfo.processInfo.environment["TP_ROWS"] != nil { for r in rows { for x in r { FileHandle.standardError.write(String(format: "%.3f %.2f-%.2f %.2f ", x.line.y, x.line.left, x.line.right, x.weight).appending(x.line.text + "\n").data(using: .utf8)!) }; FileHandle.standardError.write("\n".data(using: .utf8)!) } }
  for (a, b) in zip(rows, rows.dropFirst()) where a[0].line.y - b[0].line.y > pitch * 1.6 {        // a line may have been passed over: look again, there only
    for l in try await again(a[0].line.y - pitch * 0.4, b[0].line.y + pitch * 0.4) where l.y < a[0].line.y - pitch * 0.6 && l.y > b[0].line.y + pitch * 0.6 { place(l, 1, -1) }
  }
  rows.sort { $0[0].line.y > $1[0].line.y }
  // What only one reading saw is real when there is room for it. Otherwise it is a neighbour again, seen a little out of place.
  rows = rows.indices.filter { k in
    if rows[k].count > 1 || readings.count < 3 { return true }
    let l = rows[k][0].line, around = [k - 2, k - 1, k + 1, k + 2].filter(rows.indices.contains).flatMap { rows[$0].map { $0.line } }
    let near = Set(around.flatMap { $0.text.split(separator: " ").map { bare(String($0)) } }), mine = l.text.split(separator: " ").map { bare(String($0)) }
    if Double(mine.filter(near.contains).count) >= Double(mine.count) * 0.5 { return false }
    let up = around.filter { $0.y > l.y }.map { $0.y - l.y }.min() ?? 1, down = around.filter { $0.y < l.y }.map { l.y - $0.y }.min() ?? 1
    return min(up, down) > pitch * 0.6 || around.contains { abs($0.y - l.y) < pitch * 0.3 }
  }.map { rows[$0] }
  var lines: [(line: Line, others: [String])] = []
  for r in rows {
    var whole: [(line: Line, weight: Double)] = []                                                      // a line read in two pieces is one line
    for k in Set(r.map { $0.which }).sorted() {
      let bits = r.filter { $0.which == k }.sorted { $0.line.left < $1.line.left }
      var l = bits[0].line
      for b in bits.dropFirst() {
        let m = b.line, glue = m.text.first.map { ",.;:!?".contains($0) } == true
        l.words += glue && !l.words.isEmpty ? Array(m.words.dropFirst()) : m.words
        if glue, let w = m.words.first { l.words[l.words.count - m.words.count].text += w.text }
        l.right = m.right; l.yr = m.yr
      }
      if bits.count > 1 { l.text = l.words.map { $0.text }.joined(separator: " ") }
      whole.append((l, bits[0].weight))
    }
    let wide = whole.filter { $0.line.width > (whole.map { $0.line.width }.max() ?? 0) * 0.5 }                 // not a scrap of the line
    let (l, others) = vote(wide)
    if r.count == 1 && readings.count > 2 && (l.width < 0.05 && sound(l.text) < 0.9) { continue }          // a speck only one reading took for type
    if let p = lines.last?.line, abs(p.y - l.y) < pitch * 0.45, l.left > p.right - 0.01 { lines[lines.count - 1].line.text += " " + l.text; lines[lines.count - 1].line.right = l.right; continue }
    if let p = lines.last?.line, abs(p.y - l.y) < pitch * 0.45, l.right < p.left + 0.01 { lines[lines.count - 1].line.text = l.text + " " + p.text; lines[lines.count - 1].line.left = l.left; continue }
    lines.append((l, others.map(tidy)))
  }
  return lines
}

/// Type sets a hyphen short and a dash long, but Vision writes "-" for both. Measure them on the page.
func rules(_ g: Gray, _ l: Line, _ pitch: Double) -> Line {
  var l = l
  for (k, w) in l.words.enumerated() where w.text.contains("-") || w.text.contains("—") || w.text.contains("–") {
    let marks = w.text.indices.filter { "-–—".contains(w.text[$0]) }
    let x0 = max(0, Int((w.left - 0.008) * Double(g.w))), x1 = min(g.w, Int((w.right + 0.012) * Double(g.w)))
    let mid = l.yl + (l.yr - l.yl) * ((w.left + w.right) / 2 - l.left) / max(0.001, l.width), tall = pitch * Double(g.h)
    let y0 = max(8, Int((1 - mid) * Double(g.h) - tall * 0.16)), y1 = min(g.h - 8, Int((1 - mid) * Double(g.h) + tall * 0.2))
    guard x1 - x0 > 8, y1 > y0 else { continue }
    var hist = [Int](); for y in stride(from: y0, to: y1, by: 2) { for x in stride(from: x0, to: x1, by: 2) { hist.append(Int(g.px[y * g.w + x])) } }
    hist.sort(); let dark = (hist[hist.count / 50] + hist[hist.count * 3 / 4]) / 2, off = max(5, Int(tall * 0.12))
    var found: [(Int, Int)] = []
    for y in y0..<y1 {
      var s = -1
      for x in x0...x1 {
        let ink = x < x1 && Int(g.px[y * g.w + x]) < dark
        if ink && s < 0 { s = x }
        if !ink && s >= 0 {
          if x - s >= Int(tall * 0.14) {
            let clear = (s..<x).filter { Int(g.px[(y - off) * g.w + $0]) > dark && Int(g.px[(y + off) * g.w + $0]) > dark }.count
            if clear * 10 >= (x - s) * 9 {
              if let n = found.firstIndex(where: { $0.0 < x && $0.1 > s }) { found[n] = (min(found[n].0, s), max(found[n].1, x)) } else { found.append((s, x)) }
            }
          }
          s = -1
        }
      }
    }
    found.sort { $0.0 < $1.0 }
    if ProcessInfo.processInfo.environment["TP_DASH"] != nil { FileHandle.standardError.write("\(w.text) \(found.map { Double($0.1 - $0.0) / tall })\n".data(using: .utf8)!) }
    let long = found.map { Double($0.1 - $0.0) > tall * 0.375 }, sure = long.filter { $0 }.count            // scraps of letters are found too, all of them short
    let kinds = sure == marks.count ? marks.map { _ in true } : sure == 0 ? marks.map { _ in false } : found.count == marks.count ? long : []
    var t = Array(w.text)
    for (m, k) in zip(marks, kinds) { t[w.text.distance(from: w.text.startIndex, to: m)] = k ? "—" : "-" }
    l.words[k].text = String(t)
  }
  l.text = l.words.map { $0.text }.joined(separator: " ")
  return l
}
func pitch(_ l: [Line]) -> Double { let y = l.map { $0.y }.sorted(by: >); return max(0.008, median(zip(y, y.dropFirst()).map { $0 - $1 })) }

let WORK = ProcessInfo.processInfo.environment["TP_WORK"]        // a folder for pictures of the straightened pages and their lines
let DROP = ProcessInfo.processInfo.environment["TP_DROP"]        // for testing: pretend a line with this text wasn't seen
func jpeg(_ i: CGImage) -> Data { NSBitmapImageRep(cgImage: i).representation(using: .jpeg, properties: [.compressionFactor: 0.8])! }

func read(_ path: String) async -> [Page] {
  let name = (path as NSString).lastPathComponent
  do {
    guard var im = photo(path) else { throw CocoaError(.fileReadCorruptFile) }
    var first = try await scan(im)
    let ways = (0..<4).map { q in first.filter { $0.turn == q }.reduce(0) { $0 + $1.text.count } }, way = ways.indices.max { ways[$0] < ways[$1] }!
    if way != 0 && ways[way] > 20 { im = turned(im, way); first = try await scan(im) }             // the book was photographed sideways
    let seen = cutAtGutter(first.filter { $0.turn == 0 }), found = columns(seen)
    func page(_ lines: [Line], _ seen: [Seen]) -> Page {
      let p = paragraphs(lines)
      return Page(file: name, folio: p.folio, open: p.open, paras: p.paras, check: doubtful(p.paras), lines: seen, error: nil)
    }
    if found.isEmpty { return [page(seen.sorted { $0.y > $1.y }, [])] }          // a sign, a title, a few lines: nothing to measure by
    let g = gray(im)
    var pages: [Page] = []
    for (n, c) in found.enumerated() {
      var big = flatten(g, c, width: 2400)
      for _ in 0..<2 {                                                             // the second look starts from nearly level lines
        guard let s = curl(big, pitch: pitch(c.lines) / (c.top - c.bottom)) else { break }
        big = level(big, s)
      }
      let flat = image(big), small = image(shrunk(big, to: 1500)), strips = image(shrunk(big, to: 1100)), clean = even(big), lit = image(shrunk(clean, to: 1900))
      let measured = { (r: [Line]) in let p = pitch(r); return r.map { rules(big, $0, p) } }
      // One after another: several requests at once crash inside Apple's TextRecognition (macOS 26.6). Run this program once per photo instead.
      let a = try await scan(flat), b = try await scan(flat, corrected: false), d = try await scan(small), e = try await scan(lit)
      let quick = try await scan(small, corrected: false, quick: true)                 // other mistakes than the careful reader's: where they differ, something is wrong
      let readings = [(measured(a), 1.15), (measured(b), 0.9), (d, 1.05), (e, 1.0)]
      let lines = try await combine(readings) { hi, lo in
        let y0 = max(0, Int((1 - hi) * Double(big.h))), y1 = min(big.h, Int((1 - lo) * Double(big.h)))
        guard y1 - y0 > 20 else { return [] }
        let strip = try await scan(image(Gray(px: Array(big.px[(y0 * big.w)..<(y1 * big.w)]), w: big.w, h: y1 - y0)))
        let y = { (v: Double) in 1 - (Double(y0) + (1 - v) * Double(y1 - y0)) / Double(big.h) }
        return strip.map { var l = $0; l.yl = y(l.yl); l.yr = y(l.yr); return l }
      }
      let stem = "\((name as NSString).deletingPathExtension)-\(n)", tall = pitch(lines.map { $0.0 })
      if let d = WORK { try jpeg(flat).write(to: URL(fileURLWithPath: "\(d)/\(stem).jpg")) }
      pages.append(page(lines.map { $0.0 }, try lines.enumerated().map { k, l in         // with a picture of each line, for review.py to look at again
        guard let d = WORK else { return Seen(text: tidy(l.0.text), others: l.1, image: nil) }
        let high = Double(strips.height), y0 = max(0, Int((1 - l.0.y - tall * 0.8) * high)), y1 = min(strips.height, Int((1 - l.0.y + tall * 0.8) * high)), file = "\(d)/\(stem)-\(k).jpg"
        guard y1 - y0 > 10, let c = strips.cropping(to: CGRect(x: 0, y: y0, width: strips.width, height: y1 - y0)) else { return Seen(text: tidy(l.0.text), others: l.1, image: nil) }
        try jpeg(c).write(to: URL(fileURLWithPath: file))
        let same = quick.filter { abs($0.y - l.0.y) < tall * 0.4 }.sorted { $0.left < $1.left }.map { $0.text }.joined(separator: " ")
        return Seen(text: tidy(l.0.text), others: l.1, witness: same.isEmpty ? nil : tidy(same), image: file)
      }))
      if let d = WORK {
        for (k, (a, b)) in zip(lines, lines.dropFirst()).enumerated() where (1.6...2.6).contains((a.0.y - b.0.y) / tall) {     // room for one more line
          let mid = 1 - (a.0.y + b.0.y) / 2, px = tall * Double(clean.h), y = Int(mid * Double(clean.h)), half = Int(px * 0.35)
          guard y > half, y + half < clean.h else { continue }
          let band = clean.px[((y - half) * clean.w)..<((y + half) * clean.w)], ink = Double(band.reduce(0) { $0 + ($1 < 110 ? 1 : 0) }) / (px * px)
          if ProcessInfo.processInfo.environment["TP_ROWS"] != nil { FileHandle.standardError.write("ink \(ink) after \(a.0.text)\n".data(using: .utf8)!) }
          let high = Double(strips.height), y0 = max(0, Int((mid - tall * 0.65) * high)), y1 = min(strips.height, Int((mid + tall * 0.65) * high)), file = "\(d)/\(stem)-\(k)+.jpg"
          guard ink > 0.1, let c = strips.cropping(to: CGRect(x: 0, y: y0, width: strips.width, height: y1 - y0)) else { continue }
          try jpeg(c).write(to: URL(fileURLWithPath: file))
          pages[pages.count - 1].missed.append(Missed(after: tidy(a.0.text), before: tidy(b.0.text), image: file))
        }
      }
    }
    return pages
  } catch {
    return [Page(file: name, folio: nil, open: false, paras: [], check: [], lines: [], error: "\(error)")]
  }
}

let sem = DispatchSemaphore(value: 0)
Task.detached {
  if CommandLine.arguments.dropFirst().first == "--unknown" {              // which of these words no dictionary has
    print(CommandLine.arguments.dropFirst(2).filter { !known($0) }.joined(separator: "\n")); sem.signal(); return
  }
  var pages: [Page] = []
  for p in CommandLine.arguments.dropFirst() { pages += await read(p) }
  let enc = JSONEncoder(); enc.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes, .sortedKeys]
  FileHandle.standardOutput.write(try! enc.encode(pages))
  sem.signal()
}
sem.wait()
