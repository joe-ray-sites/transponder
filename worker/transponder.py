#!/usr/bin/env python3
"""Transponder's engine: page photos -> words (Apple Vision) -> a voice (Google Gemini) -> a timed recording.

    transponder.py plan  DATA            which stages have work (writes read=/speak= to $GITHUB_OUTPUT)
    transponder.py read  DATA --ocr BIN  photos -> words           (macOS only: BIN is ocr.swift, compiled)
    transponder.py speak DATA            words -> recordings; also the voice samples when they are asked for
    add --push to commit and push DATA after each item
    add --parts DIR to speak, to keep finished passages there so an interrupted recording carries on where it stopped

DATA is a checkout of the private library repo:
    books.json, items/<id>.json          written by the app
    photos/<id>/*                        written by the app
    results/<id>.json, audio/*, voices/* written here
The two sides never write the same file, so their commits never conflict.
Needs only the standard library. GEMINI_API_KEY comes from the environment; it is never printed or stored.
"""
import argparse, array, base64, concurrent.futures, datetime, glob, hashlib, json, os, re, shutil, subprocess, sys, tempfile, threading, time
import urllib.error, urllib.request, wave

MODEL = os.environ.get("TP_MODEL") or "gemini-3.8-flash-tts"
URL = os.environ.get("TP_TTS_URL") or "https://generativelanguage.googleapis.com/v1beta/interactions"
RATE = 24000
CHUNK = 3000          # characters per request: about 200 s of speech, well under Google's 655 s ceiling. Google's free plan allows
                      # 10 requests a day, so this decides how many pages fit in one: ten book pages (21,000 characters) take 8
GAP = 0.45            # seconds of quiet between chunks (they always break between paragraphs or sentences)
WORKERS = 3

VOICES = {"Zephyr": "Bright", "Puck": "Upbeat", "Charon": "Informative", "Kore": "Firm", "Fenrir": "Excitable", "Leda": "Youthful",
          "Orus": "Firm", "Aoede": "Breezy", "Callirrhoe": "Easy-going", "Autonoe": "Bright", "Enceladus": "Breathy", "Iapetus": "Clear",
          "Umbriel": "Easy-going", "Algieba": "Smooth", "Despina": "Smooth", "Erinome": "Clear", "Algenib": "Gravelly",
          "Rasalgethi": "Informative", "Laomedeia": "Upbeat", "Achernar": "Soft", "Alnilam": "Firm", "Schedar": "Even", "Gacrux": "Mature",
          "Pulcherrima": "Forward", "Achird": "Friendly", "Zubenelgenubi": "Casual", "Vindemiatrix": "Gentle", "Sadachbia": "Lively",
          "Sadaltager": "Knowledgeable", "Sulafat": "Warm"}
# Gemini has no pitch or speed dial; both are asked for in words. Keep the ids in step with the app's DELIVERY tables.
PITCH = {"lower": "in a noticeably lower, deeper pitch than usual", "natural": "", "higher": "in a noticeably higher, lighter pitch than usual"}
PACE = {"slow": "at a slow, unhurried pace", "natural": "at a steady, natural pace", "brisk": "at a brisk pace"}
STYLE = {"storyteller": "like an audiobook narrator, warm and expressive, giving dialogue a little character", "plain": "plainly and clearly, without acting",
         "warm": "gently and warmly, like reading to a friend by the fire", "dramatic": "with real drama and feeling, like a stage performance"}
SAMPLE = "Hello, I'm {name}. Give me a page, and I'll read it to you."


class Stop(Exception):
    """A problem worth telling the reader about, in plain words."""


class DayLimit(Stop):
    """Google won't take any more requests today."""


class Gate:
    """What Google has said about its limits, shared by every worker so they all slow down or stop together."""
    def __init__(self):
        self.lock, self.next, self.gap, self.shut = threading.Lock(), 0.0, 0.0, False

    def wait(self):
        while True:
            with self.lock:
                if self.shut:
                    raise DayLimit("Google’s limit for today is used up. Tap Try again tomorrow.")
                left = self.next - time.monotonic()
                if left <= 0:
                    self.next = time.monotonic() + self.gap
                    return
            time.sleep(min(left, 5))

    def refused(self, detail):
        """Take in a 429. True when it said how long to wait; raises DayLimit when that is tomorrow."""
        m = re.search(r"retry in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?", detail)
        secs = sum(float(v or 0) * k for v, k in zip(m.groups(), (3600, 60, 1))) if m else 0
        with self.lock:
            if re.search(r"per[ _]?day", detail, re.I) or secs > 900:
                self.shut = True
            elif secs:
                per = re.search(r"(\d+) requests per minute", detail)
                self.gap = 60 / max(1, int(per.group(1))) if per else self.gap
                self.next = max(self.next, time.monotonic() + secs + 1)
        if self.shut:
            self.wait()
        return bool(secs)


GATE = Gate()


def load(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=1)
        f.write("\n")


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ── what needs doing ────────────────────────────────────────────────────────

def items(data):
    out = []
    for p in glob.glob(os.path.join(data, "items", "*.json")):
        it = load(p)
        if it and re.fullmatch(r"[a-z0-9-]{4,40}", str(it.get("id", ""))) and os.path.basename(p) == it["id"] + ".json":
            out.append(it)
    return sorted(out, key=lambda i: i.get("req") or i.get("created") or "")


def result(data, it):
    return load(os.path.join(data, "results", it["id"] + ".json"), {}) or {}


def photo_key(it):
    return "|".join(it.get("photos") or [])


def wants_reading(it, res):
    if it.get("text") or not it.get("photos"):
        return False
    if res.get("photoKey") == photo_key(it) and (res.get("paras") or res.get("stage") == "error"):
        return bool(it.get("req")) and not res.get("paras") and res.get("req") != it.get("req")   # a retry
    return True


def wants_voice(it, res):
    return bool(it.get("req")) and not (res.get("req") == it["req"] and res.get("stage") in ("done", "error"))


def wants_samples(data):
    r = load(os.path.join(data, "voices", "request.json"))
    return bool(r) and (load(os.path.join(data, "voices", "index.json"), {}) or {}).get("req") != r.get("req")


# ── saving to GitHub ────────────────────────────────────────────────────────

def git(data, *args, check=True):
    return subprocess.run(["git", "-C", data] + list(args), check=check, capture_output=True, text=True)


def push(data, message, on):
    if not on:
        return
    git(data, "add", "--sparse", "--", *[d for d in ("results", "audio", "voices") if os.path.isdir(os.path.join(data, d))])
    if git(data, "diff", "--cached", "--quiet", check=False).returncode == 0:
        return
    git(data, "commit", "-m", message)
    for attempt in range(6):
        if git(data, "push", check=False).returncode == 0:
            return
        time.sleep(1 + attempt * 2)
        git(data, "pull", "--rebase")
    raise SystemExit("could not push to the library")


# ── photos -> words ─────────────────────────────────────────────────────────

def join_pages(pages):
    paras = []
    for page in pages:
        for i, t in enumerate(page["paras"]):
            if i == 0 and page.get("open") and paras and not re.search(r"[.!?]['\")]*$", paras[-1]):
                paras[-1] += t if paras[-1].endswith("—") else " " + t
            else:
                paras.append(t)
    return paras


def read(data, ocr, on):
    for it in items(data):
        res = result(data, it)
        if not wants_reading(it, res):
            continue
        out = {"id": it["id"], "req": it.get("req"), "photoKey": photo_key(it), "at": now()}
        paths = [os.path.join(data, p) for p in it["photos"]]
        missing = [p for p in paths if not os.path.abspath(p).startswith(os.path.abspath(os.path.join(data, "photos")) + os.sep) or not os.path.isfile(p)]
        if missing:
            out.update(stage="error", error="Some of the photos didn’t arrive. Remove this capture and add the photos again.")
        else:
            run = subprocess.run([ocr] + paths, capture_output=True, text=True)
            pages = json.loads(run.stdout) if run.returncode == 0 and run.stdout else []
            for p in pages:
                if p.get("error"):
                    print("  vision:", p["file"], p["error"], file=sys.stderr)
            paras = join_pages(pages)
            out["pages"] = [{"file": p["file"], "folio": p.get("folio"), "words": sum(len(t.split()) for t in p["paras"])} for p in pages]
            out["check"] = sorted({w for p in pages for w in p["check"]})
            if paras:
                out.update(stage="words", paras=paras)
            elif not pages or any(p.get("error") for p in pages):
                out.update(stage="error", error="The photos couldn’t be read. Try again, or retake them.")
            else:
                out.update(stage="error", error="No words were found in these photos. Try again closer, with more light.")
        save(os.path.join(data, "results", it["id"] + ".json"), out)
        print("read", it["id"], out["stage"], sum(len(t.split()) for t in out.get("paras", [])), "words")
        push(data, "Words: " + it["id"], on)


# ── words -> voice ──────────────────────────────────────────────────────────

def sentences(para):
    """Split a paragraph for the read-along. Joining the pieces with single spaces gives the paragraph back."""
    parts, start = [], 0
    for m in re.finditer(r"[.!?…]+['\"”’)\]]*\s+(?=['\"“‘(\[]?[A-Z0-9])", para):
        head = para[start:m.end()].strip()
        if re.search(r"(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|St|Rev|Prof|Sr|Jr|vs|v|etc|cf|No|Vol|[A-Z])\.$", head):
            continue
        parts.append(head)
        start = m.end()
    tail = para[start:].strip()
    return parts + ([tail] if tail else [])


def chunks(paras):
    """[(first_sentence_index, [sentence, ...], text)]: whole paragraphs where they fit, else whole sentences."""
    out, cur, size, idx, text = [], [], 0, 0, ""
    def close():
        nonlocal cur, size, text
        if cur:
            out.append((idx - len(cur), cur, text))
        cur, size, text = [], 0, ""
    for p in paras:
        plen = sum(len(s) + 1 for s in p)
        if cur and size + plen > CHUNK:
            close()
        for k, s in enumerate(p):
            if cur and size + len(s) > CHUNK:
                close()
            text += ("" if not text else "\n\n" if k == 0 else " ") + s
            cur.append(s)
            size += len(s) + 1
            idx += 1
    close()
    return out


def style_of(it):
    bits = [STYLE.get(it.get("style"), STYLE["storyteller"]), PACE.get(it.get("pace"), PACE["natural"]), PITCH.get(it.get("pitch"), "")]
    note = re.sub(r"\s+", " ", str(it.get("note") or "")).strip()[:200]
    return "Read aloud " + ", ".join(b for b in bits if b) + ("." if not note else ". " + note)


def ask_gemini(text, voice, style):
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        raise Stop("The Gemini key hasn’t been added yet, so there’s no voice to read with. Add it, then tap Try again.")
    body = {"model": MODEL,
            "input": [{"type": "user_input", "content": [{"type": "text", "text": text, "annotations": [{"type": "speech_metadata", "style": style}]}]}],
            "response_format": {"type": "audio"}, "generation_config": {"speech_config": [{"voice": voice}]}}
    last, attempt, waits = "no answer", 0, 0
    while attempt < 6:
        if attempt:
            time.sleep(min(60, 4 * 2 ** attempt))
        attempt += 1
        GATE.wait()
        req = urllib.request.Request(URL, json.dumps(body).encode(), {"Content-Type": "application/json", "x-goog-api-key": key})
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                reply = json.load(r)
            found = [c for s in reply.get("steps", []) if s.get("type") == "model_output" for c in s.get("content", []) if c.get("type") == "audio" and c.get("data")]
            if found:
                pcm = to_pcm(base64.b64decode(found[-1]["data"]))
                if reply.get("status") != "incomplete" and len(pcm) / RATE >= len(text) / 26:   # nobody reads faster: it stopped early
                    return pcm
                last = "it stopped reading part-way"
            else:
                last = "it sent no sound back"
        except urllib.error.HTTPError as e:
            detail = e.read(2000).decode("utf-8", "replace")
            print("  gemini", e.code, detail[:600], file=sys.stderr)
            if e.code in (401, 403) or "API_KEY_INVALID" in detail or "API key not valid" in detail:
                raise Stop("Google didn’t accept the Gemini key. Check the key, then tap Try again.")
            if e.code in (400, 404):
                raise Stop("Google’s voice service refused this text (error %d). The details are in the run’s log on GitHub." % e.code)
            last = "it’s over its limit for now" if e.code == 429 else "error %d" % e.code
            if e.code == 429 and GATE.refused(detail) and waits < 12:       # it said when to come back: that isn't a failed try
                waits, attempt = waits + 1, 0
        except (urllib.error.URLError, OSError, ValueError) as e:
            print("  gemini", type(e).__name__, e, file=sys.stderr)
            last = "the connection dropped"
    raise Stop("Google’s voice service didn’t finish: %s. Tap Try again in a little while." % last)


def to_pcm(raw):
    """WAV (or bare L16) bytes -> 24 kHz mono samples."""
    if raw[:4] == b"RIFF":
        at = 12
        while at + 8 <= len(raw):
            tag, n = raw[at:at + 4], int.from_bytes(raw[at + 4:at + 8], "little")
            if tag == b"fmt ":
                ch, rate = int.from_bytes(raw[at + 10:at + 12], "little"), int.from_bytes(raw[at + 12:at + 16], "little")
                if (ch, rate) != (1, RATE):
                    raise ValueError("unexpected sound format: %d ch, %d Hz" % (ch, rate))
            if tag == b"data":
                raw = raw[at + 8:at + 8 + n] if n and n < len(raw) else raw[at + 8:]
                break
            at += 8 + n + (n & 1)
    pcm = array.array("h")
    pcm.frombytes(raw[:len(raw) // 2 * 2])
    if sys.byteorder == "big":
        pcm.byteswap()
    return pcm


def quiet_spots(pcm):
    """[(middle, length)] in seconds of every pause of 0.16 s or more."""
    f = RATE // 50
    level = [sum(map(abs, pcm[i:i + f:4])) for i in range(0, len(pcm) - f, f)]
    if not level:
        return []
    floor = sorted(level)[int(len(level) * 0.9)] * 0.06
    spots, run = [], 0
    for i, v in enumerate(level + [floor + 1]):
        if v <= floor:
            run += 1
        else:
            if run >= 8:
                spots.append(((i - run / 2) / 50, run / 50))
            run = 0
    return spots


def sentence_times(sents, pcm):
    """When each sentence starts. Length says roughly how long each one should take; of all the ways to pin the breaks to real pauses,
    this picks the one that fits best overall. (Taking the nearest pause one at a time drifts in passages over a minute or two.)"""
    total, weight = len(pcm) / RATE, [len(s) + 12 for s in sents]
    rate = total / sum(weight)
    pauses = [(mid + length / 2, min(length, 0.9)) for mid, length in quiet_spots(pcm)]
    off = lambda took, due: ((took - due) / (0.22 * due + 0.35)) ** 2
    row = [(0.0, 0.0, 0)]                                       # (start, cost so far, which entry of the row before)
    rows, due_at = [row], 0.0
    for w in weight[:-1]:
        due = max(0.3, w * rate)
        due_at += due
        options = [o for o in pauses if abs(o[0] - due_at) < 25] + [(p[0] + due, -0.25) for p in row]   # or no pause at all
        new = []
        for at, length in options:
            best = min(((p[1] + off(at - p[0], due), k) for k, p in enumerate(row) if at > p[0] + 0.25), default=None)
            if best:
                new.append((at, best[0] - length * 4, best[1]))
        row = sorted(new, key=lambda n: n[1])[:60]
        rows.append(row)
    k = min(range(len(row)), key=lambda n: row[n][1] + off(total - row[n][0], weight[-1] * rate))
    times = []
    for row in reversed(rows):
        times.append(round(min(row[k][0], total), 2))
        k = row[k][2]
    return times[::-1]


def encode(pcm, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        wav = os.path.join(tmp, "a.wav")
        with wave.open(wav, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
            w.writeframes(pcm.tobytes())
        if shutil.which("ffmpeg"):
            cmd = ["ffmpeg", "-v", "error", "-y", "-i", wav, "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", path]
        else:
            cmd = ["afconvert", "-f", "m4af", "-d", "aac", "-b", "64000", wav, path]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)


def part_file(folder, *what):
    return os.path.join(folder, hashlib.sha256("\0".join((MODEL,) + what).encode()).hexdigest()[:40] + ".pcm")


def speak_part(text, voice, style, folder):
    """One passage: from the parts kept by an earlier try, else from Google (and then kept)."""
    path = part_file(folder, voice, style, text) if folder else None
    if path and os.path.isfile(path):
        pcm = array.array("h")
        with open(path, "rb") as f:
            pcm.frombytes(f.read())
        return pcm
    pcm = ask_gemini(text, voice, style)
    if path:
        os.makedirs(folder, exist_ok=True)
        with open(path + ".new", "wb") as f:
            f.write(pcm.tobytes())
        os.replace(path + ".new", path)                          # never leaves half a passage under the real name
    return pcm


def speak_item(data, it, res, folder=None, used=None):
    paras = [p.strip() for p in re.split(r"\n\s*\n", it["text"]) if p.strip()] if it.get("text") else res.get("paras")
    if not paras:
        if res.get("stage") == "error" and res.get("req") == it["req"]:
            return res
        raise Stop("There are no words to read yet.")
    if it.get("voice") not in VOICES:
        raise Stop("Choose a voice first.")
    split = [sentences(re.sub(r"\s+", " ", p)) for p in paras]
    parts = chunks(split)
    style = style_of(it)
    with concurrent.futures.ThreadPoolExecutor(WORKERS) as pool:
        jobs = [pool.submit(speak_part, text, it["voice"], style, folder) for _, _, text in parts]
        concurrent.futures.wait(jobs, return_when=concurrent.futures.FIRST_EXCEPTION)
        for j in jobs:
            j.cancel()                                           # only stops what hasn't started; passages under way still get kept
    trouble = [j.exception() for j in jobs if not j.cancelled() and j.exception()]
    if trouble:
        worst = next((e for e in trouble if isinstance(e, DayLimit)), trouble[0])
        done = sum(os.path.isfile(part_file(folder, it["voice"], style, text)) for _, _, text in parts) if folder else 0
        if done and isinstance(worst, DayLimit):
            raise DayLimit("Google’s limit for today is used up. %d of %d parts are recorded and kept. Tap Try again tomorrow to finish." % (done, len(parts)))
        raise worst
    sounds = [j.result() for j in jobs]
    if folder and used is not None:
        used.update(part_file(folder, it["voice"], style, text) for _, _, text in parts)
    full, times, rest = array.array("h"), [], array.array("h", bytes(int(RATE * GAP) * 2))
    for n, ((_, sents, _), pcm) in enumerate(zip(parts, sounds)):
        if n:
            full.extend(rest)
        base = len(full) / RATE
        times += [round(base + t, 2) for t in sentence_times(sents, pcm)]
        full.extend(pcm)
    audio = "audio/%s-%s.m4a" % (it["id"], re.sub(r"\D", "", str(it["req"]))[-14:])
    encode(full, os.path.join(data, audio))
    old = res.get("audio")
    if old and old != audio and re.fullmatch(r"audio/[a-z0-9-]+\.m4a", old):
        if os.path.exists(os.path.join(data, old)):
            os.remove(os.path.join(data, old))
        git(data, "rm", "-q", "--cached", "--sparse", "--ignore-unmatch", "--", old, check=False)   # on GitHub old audio is never downloaded
    out = {k: res[k] for k in ("photoKey", "pages", "check") if k in res}
    out.update(id=it["id"], req=it["req"], stage="done", at=now(), paras=paras, script=split, times=times, audio=audio,
               duration=round(len(full) / RATE, 1), voice=it["voice"], model=MODEL)
    return out


def median_pitch(pcm):
    """The voice's middle pitch in Hz, by autocorrelation over a spread of loud frames."""
    s = pcm[::3]; rate, n, found = RATE // 3, 480, []
    frames = [s[i:i + n * 2] for i in range(0, len(s) - n * 2, n)]
    frames.sort(key=lambda f: -sum(map(abs, f)))
    for f in frames[:max(8, len(frames) // 3)]:
        a = f[:n]; e = sum(x * x for x in a) or 1
        best = max(range(rate // 400, rate // 65), key=lambda lag: sum(x * y for x, y in zip(a, f[lag:lag + n])) / ((e * (sum(y * y for y in f[lag:lag + n]) or 1)) ** 0.5))
        found.append(rate / best)
    return round(sorted(found)[len(found) // 2]) if found else 0


def speak_samples(data):
    req, index = load(os.path.join(data, "voices", "request.json")), {}
    def one(name):
        pcm = ask_gemini(SAMPLE.format(name=name), name, "Read aloud in your natural voice")
        encode(pcm, os.path.join(data, "voices", name + ".m4a"))
        return name, {"hz": median_pitch(pcm)}
    error = None
    try:
        with concurrent.futures.ThreadPoolExecutor(WORKERS) as pool:
            for name, info in pool.map(one, VOICES):
                index[name] = info
    except Stop as e:
        error = str(e)
    save(os.path.join(data, "voices", "index.json"), {"req": req.get("req"), "at": now(), "voices": index, "error": error})


def speak(data, on, folder=None):
    if folder:
        os.makedirs(folder, exist_ok=True)
        for p in glob.glob(os.path.join(folder, "*")):
            if p.endswith(".new") or time.time() - os.path.getmtime(p) > 14 * 86400:
                os.remove(p)
    for it in items(data):
        res = result(data, it)
        if not wants_voice(it, res):
            continue
        used = set()
        try:
            out = speak_item(data, it, res, folder, used)
        except Stop as e:
            out = dict(res, id=it["id"], req=it["req"], stage="error", error=str(e), at=now())
        except Exception as e:                                   # one bad item must not strand the rest
            print("  ", type(e).__name__, e, file=sys.stderr)
            out = dict(res, id=it["id"], req=it["req"], stage="error", at=now(), error="Something went wrong while making this recording. Tap Try again.")
        if out["stage"] == "done":
            out.pop("error", None)
        save(os.path.join(data, "results", it["id"] + ".json"), out)
        print("speak", it["id"], out["stage"], out.get("duration", ""), out.get("error", ""))
        push(data, "Voice: " + it["id"], on)
        for p in used if out["stage"] == "done" else ():         # the recording is safe now; recording these pages again starts fresh
            os.remove(p)
    if wants_samples(data):
        speak_samples(data)
        push(data, "Voice samples", on)


def main():
    a = argparse.ArgumentParser()
    a.add_argument("stage", choices=("plan", "read", "speak")); a.add_argument("data")
    a.add_argument("--ocr"); a.add_argument("--push", action="store_true"); a.add_argument("--parts")
    a = a.parse_args()
    if a.stage == "plan":
        all_ = [(i, result(a.data, i)) for i in items(a.data)]
        r = any(wants_reading(i, x) for i, x in all_)
        s = any(wants_voice(i, x) for i, x in all_) or wants_samples(a.data)
        line = "read=%s\nspeak=%s\n" % (str(r).lower(), str(s).lower())
        sys.stdout.write(line)
        if os.environ.get("GITHUB_OUTPUT"):
            with open(os.environ["GITHUB_OUTPUT"], "a") as f:
                f.write(line)
    elif a.stage == "read":
        read(a.data, a.ocr or "./ocr", a.push)
    else:
        speak(a.data, a.push, a.parts)


if __name__ == "__main__":
    main()
