#!/usr/bin/env python3
"""Transponder's engine: page photos -> words (Apple Vision) -> a voice (Google Gemini) -> a timed recording.

    transponder.py plan  DATA            which stages have work (writes read=/speak= to $GITHUB_OUTPUT)
    transponder.py wait  DATA            gives the owner's own Mac (home.py) the first chance to read; writes read=false once it has
    transponder.py read  DATA --ocr BIN  photos -> words           (macOS only: BIN is ocr.swift, compiled)
    transponder.py speak DATA            words -> recordings, a group at a time, within Google's daily limit
    add --push to commit and push DATA after each item
    add --parts DIR to speak, to keep finished passages there so an interrupted recording carries on where it stopped

DATA is a checkout of the private library repo:
    books.json, items/<id>.json          written by the app
    photos/<id>/*                        written by the app
    results/<id>.json, audio/*           written here
    usage.json                           written here: Google's limits, and how much of today's is used; and this month's Mac minutes
A recording too long for today is published as far as it goes (stage "part"), and carries on by itself after Google's limit resets.
The two sides never write the same file, so their commits never conflict.
Needs only the standard library. GEMINI_API_KEY comes from the environment; it is never printed or stored.
"""
import argparse, array, base64, concurrent.futures, datetime, difflib, glob, hashlib, json, os, re, shutil, subprocess, sys, tempfile, threading, time
import urllib.error, urllib.request, wave, zoneinfo

import review

MODEL = os.environ.get("TP_MODEL") or "gemini-3.8-flash-tts"
URL = os.environ.get("TP_TTS_URL") or "https://generativelanguage.googleapis.com/v1beta/interactions"
RATE = 24000
CHUNK = 3000          # characters per request: about 200 s of speech, well under Google's 655 s ceiling. Google's free plan allows
                      # 10 requests a day, so this decides how many pages fit in one: ten book pages (21,000 characters) take 8
SCRAP = 450
MAC_MINUTES = 150     # GitHub's free plan has about 200 Mac minutes a month. The careful check stops here, so that plain reading never runs out
HOME = bool(os.environ.get("TP_HOME"))      # running on the owner's Mac: no minutes to count, and a real graphics chip
HOME_MINUTES = 10     # how long GitHub waits for that Mac to start on new photos before its own does them
STALE = {"home": 15, "github": 25}          # minutes after which whoever said "I'm reading this" must have stopped
PER_MINUTE, PER_DAY = 3, 10     # Google's free plan, until Google says otherwise
GROUP = 3             # passages recorded together; the first group is published at once, so there is something to play within minutes
RUNS = ((8, 17), (14, 17))      # when the library's workflow wakes by itself (UTC). Keep in step with its "schedule"
PACIFIC = zoneinfo.ZoneInfo("America/Los_Angeles")      # Google's day ends at midnight there
GAP = 0.45            # seconds of quiet between chunks (they always break between paragraphs or sentences)
WORKERS = 3
WAIT = 15             # seconds between looks while waiting for the owner's Mac
READER = 5            # raise it when the reader gets better: recordings still unfinished are then read again, from where the voice has got to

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


class Stop(Exception):
    """A problem worth telling the reader about, in plain words."""


class Later(Stop):
    """Google can't go on just now. What is recorded so far still counts."""


class DayLimit(Later):
    """Google won't take any more requests today."""


class Cancelled(Exception):
    """The reader took this capture out of the library while it was being worked on."""


class Allowance:
    """Google's limits and how much of today's is used, so a run is planned before anything is sent. Shared by every worker.
    A limit of None means Google has shown there isn't one worth planning around (billing is on)."""
    def __init__(self):
        self.lock, self.path, self.recent, self.hold = threading.Lock(), None, [], 0.0
        self.day, self.sent, self.limit, self.rate, self.probe = self.today(), 0, PER_DAY, PER_MINUTE, False

    @staticmethod
    def today():
        return datetime.datetime.now(PACIFIC).date().isoformat()

    def open(self, data):
        self.path = os.path.join(data, "usage.json")
        u = load(self.path, {}) or {}
        self.limit, self.rate = u.get("limit", PER_DAY), u.get("rate", PER_MINUTE)
        self.sent = u.get("sent", 0) if u.get("day") == self.day else 0

    def keep(self):
        if self.path:
            save(self.path, {**(load(self.path, {}) or {}), "day": self.day, "sent": self.sent, "limit": self.limit, "rate": self.rate, "at": now()})

    def room(self):
        """How many more requests today allows."""
        if self.day != self.today():
            self.day, self.sent = self.today(), 0
        return 10 ** 6 if self.limit is None else max(0, self.limit - self.sent)

    def take(self):
        """Wait for a turn, and count it."""
        while True:
            with self.lock:
                if not self.room() and not self.probe:
                    raise DayLimit("Google’s limit for today is used up.")
                t = time.monotonic()
                self.recent = [x for x in self.recent if x > t - 61]
                left = self.hold - t
                if self.rate and len(self.recent) >= self.rate:
                    left = max(left, self.recent[0] + 61 - t)
                if left <= 0:
                    self.probe = False
                    self.recent.append(t)
                    self.sent += 1
                    return
            time.sleep(min(left, 5))

    def answered(self):
        """Google took a request. If that was past the limit we knew, the plan has changed: stop holding back."""
        with self.lock:
            if self.limit is not None and self.sent > self.limit:
                self.limit = self.rate = None

    def refused(self, detail):
        """Take in a 429. True when it said how long to wait; raises DayLimit when that is tomorrow."""
        m = re.search(r"retry in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?", detail)
        secs = sum(float(v or 0) * k for v, k in zip(m.groups(), (3600, 60, 1))) if m else 0
        with self.lock:
            self.sent = max(0, self.sent - 1)
            if re.search(r"per[ _]?day", detail, re.I) or secs > 900:
                n = re.search(r"(\d+) requests per day", detail)
                self.limit = int(n.group(1)) if n else self.limit if self.limit is not None else max(1, self.sent)
                self.sent = max(self.sent, self.limit)
                raise DayLimit("Google’s limit for today is used up.")
            if secs:
                n = re.search(r"(\d+) requests per minute", detail)
                self.rate = max(1, int(n.group(1))) if n else self.rate
                self.hold = max(self.hold, time.monotonic() + secs + 1)
        return bool(secs)

    def next_run(self):
        """When the workflow next wakes with requests to spend."""
        t = datetime.datetime.now(datetime.timezone.utc)
        if not self.room():
            tomorrow = datetime.datetime.now(PACIFIC).date() + datetime.timedelta(days=1)
            t = datetime.datetime.combine(tomorrow, datetime.time(), PACIFIC).astimezone(datetime.timezone.utc)
        runs = [datetime.datetime.combine(t.date() + datetime.timedelta(days=d), datetime.time(*hm), datetime.timezone.utc) for d in (0, 1) for hm in RUNS]
        return next(x for x in runs if x >= t).strftime("%Y-%m-%dT%H:%M:%SZ")


ALLOW = Allowance()


def mac_used(data):
    """Minutes of GitHub's Mac used this month."""
    m = (load(os.path.join(data, "usage.json"), {}) or {}).get("mac") or {}
    return m.get("minutes", 0) if m.get("month") == now()[:7] else 0


def mac_spend(data, minutes):
    path = os.path.join(data, "usage.json")
    save(path, {**(load(path, {}) or {}), "mac": {"month": now()[:7], "minutes": round(mac_used(data) + minutes, 1)}})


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
        if res.get("stage") == "part" and res.get("script") and res.get("req") == it.get("req") and res.get("reader", 1) < READER:
            return True                                                                           # read better now, and not all of it is recorded yet
        if res.get("mixed") and it.get("req") and res.get("req") != it["req"]:                    # part old reading, part new. A fresh recording
            return res.get("takeKey") != take_key(it, passages_of(it, res))                       # deserves the new one throughout; "Try now" carries on
        return bool(it.get("req")) and not res.get("paras") and res.get("req") != it.get("req")   # a retry
    return True


def wants_voice(it, res):
    if not it.get("req") or res.get("req") != it["req"]:
        return bool(it.get("req"))
    if res.get("stage") == "part":
        return not res.get("next") or res["next"] <= now()
    return res.get("stage") not in ("done", "error")


# ── saving to GitHub ────────────────────────────────────────────────────────

def git(data, *args, check=True):
    return subprocess.run(["git", "-C", data] + list(args), check=check, capture_output=True, text=True)


def push(data, message, on, it=None):
    """Save to the library. Raises Cancelled if `it` has been taken out of it meanwhile."""
    if not on:
        if it and cancelled(data, it, on):
            raise Cancelled
        return
    full = lambda p: os.path.isfile(p) or (os.path.isdir(p) and os.listdir(p))
    git(data, "add", "--sparse", "--", *[d for d in ("results", "audio", "usage.json") if full(os.path.join(data, d))])
    if git(data, "diff", "--cached", "--quiet", check=False).returncode == 0:
        return
    git(data, "commit", "-m", message)
    for attempt in range(6):
        if git(data, "push", check=False).returncode == 0:
            return
        if it and cancelled(data, it, on):                       # a removal always gets here: it moved the library on, so the push was refused
            raise Cancelled
        time.sleep(1 + attempt * 2)
        if git(data, "pull", "--rebase", check=False).returncode:
            git(data, "rebase", "--abort", check=False)
    raise SystemExit("could not push to the library")


def cancelled(data, it, on):
    """Has this capture been removed since the run began? The checkout is as old as the run, so ask GitHub. No answer counts as no."""
    name = "items/%s.json" % it["id"]
    if not on:
        return not os.path.isfile(os.path.join(data, name))
    if git(data, "fetch", "-q", "origin", "main", check=False).returncode:
        return False
    found = git(data, "ls-tree", "--name-only", "FETCH_HEAD", "--", name, check=False)
    return found.returncode == 0 and not found.stdout.strip()


def refresh(data):
    """Bring the checkout up to what GitHub has now. Nothing unsaved may be waiting in it."""
    git(data, "fetch", "-q", "origin", "main")
    git(data, "reset", "-q", "--hard", "FETCH_HEAD")


def claims(data):
    """{capture: (who, minutes ago, version)}: who is reading what. Each is a ref of its own, which GitHub lets only one side create."""
    out = {}
    for line in git(data, "ls-remote", "origin", "refs/tp/*").stdout.splitlines():
        sha, ref = line.split("\t")
        if git(data, "fetch", "-q", "--depth=1", "origin", ref, check=False).returncode:
            continue                                             # let go of in the meantime
        who, at = git(data, "show", "-s", "--format=%s %ct", sha).stdout.split()
        out[ref[len("refs/tp/"):]] = (who, (time.time() - int(at)) / 60, sha)
    return out


def claim(data, it, who):
    """Say "I'm reading this". False if the other side already is."""
    held = claims(data).get(it["id"])
    if held and held[0] != who and held[1] < STALE.get(held[0], 0):
        return False
    empty = git(data, "hash-object", "-t", "tree", "-w", "/dev/null").stdout.strip()      # no files: GitHub refuses the workflow's token any that hold workflows
    mark = git(data, "commit-tree", empty, "-m", who).stdout.strip()
    ref = "refs/tp/" + it["id"]
    return git(data, "push", "-q", "--force-with-lease=%s:%s" % (ref, held[2] if held else ""), "origin", mark + ":" + ref, check=False).returncode == 0


def release(data, it):
    git(data, "push", "-q", "origin", ":refs/tp/" + it["id"], check=False)


def wait(data):
    """True if GitHub's Mac has to read: the owner's hasn't started within HOME_MINUTES, or started and stopped."""
    began = time.time()
    while True:
        try:
            refresh(data)
            todo = [it["id"] for it in items(data) if wants_reading(it, result(data, it))]
            if not todo:
                return False
            busy = any(who == "home" and age < STALE["home"] for who, age, _ in claims(data).values())      # perhaps with another capture first
        except subprocess.CalledProcessError as e:               # GitHub didn't answer: look again
            print("  wait:", e.cmd[3], e.returncode, file=sys.stderr)
            busy = False
        if time.time() - began > (40 if busy else HOME_MINUTES) * 60:
            return True
        time.sleep(WAIT)


def drop(data, it, on):
    """Leave nothing of a removed capture behind. The app deleted what it could see; this run may have added to that since."""
    mine = re.compile(r"results/%s\.json|audio/%s-\d+(-p\d+)?\.m4a" % (it["id"], it["id"])).fullmatch
    if on:
        git(data, "reset", "-q", "--hard", "FETCH_HEAD")         # let go of anything about it that was never pushed
        for name in filter(mine, git(data, "ls-tree", "-r", "--name-only", "HEAD", "--", "results", "audio").stdout.split("\n")):
            git(data, "rm", "-q", "--cached", "--sparse", "--ignore-unmatch", "--", name)
    for d in ("results", "audio"):
        for f in glob.glob(os.path.join(data, d, "*")):
            if mine(d + "/" + os.path.basename(f)):
                os.remove(f)
    ALLOW.keep()                                                 # what was already sent still counts against today
    print("cancelled", it["id"])
    push(data, "Cancelled: " + it["id"], on)


# ── photos -> words ─────────────────────────────────────────────────────────

def join_pages(pages, unknown=lambda words: words):
    paras = []
    for page in pages:
        for i, t in enumerate(page["paras"]):
            if i == 0 and page.get("open") and paras and not re.search(r"[.!?]['\")]*$", paras[-1]):
                split = re.search(r"([^\W\d_]+)-$", paras[-1]), re.match(r"[^\W\d_]+", t)
                if all(split) and split[1].group()[0].islower() and not unknown([split[0].group(1) + split[1].group()]):
                    paras[-1] = paras[-1][:-1] + t               # a word broken over two pages: con- templated
                else:
                    paras[-1] += t if paras[-1][-1] in "—-" else " " + t
            else:
                paras.append(t)
    return paras


def look(ocr, path, work):
    """One photo -> its pages. Each photo gets a program of its own: Apple's reader crashes now and then, and then only one has to go again."""
    last = ""
    for _ in range(3):
        try:
            run = subprocess.run([ocr, path], capture_output=True, text=True, timeout=180, env=dict(os.environ, TP_WORK=work))
            if run.returncode == 0:
                return json.loads(run.stdout)
            last = "the reader stopped (%d)" % run.returncode
        except (subprocess.TimeoutExpired, ValueError) as e:
            last = type(e).__name__
        print("  vision:", os.path.basename(path), last, file=sys.stderr)
    return [{"file": os.path.basename(path), "paras": [], "check": [], "lines": [], "open": False, "error": last}]


def read(data, ocr, on, only=None):
    todo = [it for it in items(data) if wants_reading(it, result(data, it)) and (only is None or it["id"] in only)]
    who = "home" if HOME else "github"
    eyes = review.Setup() if todo and (HOME or mac_used(data) < MAC_MINUTES) else None            # made ready while the photos are being read
    began = time.time() - 60                                     # the machine was getting ready before this
    try:
        for it in todo:
            if on and not claim(data, it, who):
                print("the other Mac has it:", it["id"])
                if HOME:
                    continue
                while wants_reading(it, result(data, it)) and not claim(data, it, who):           # the voice comes after this job, so see it through
                    time.sleep(WAIT)
                    refresh(data)
            try:
                if on:
                    refresh(data)
                    if not wants_reading(it, result(data, it)):  # the other side finished it just before
                        continue
                if cancelled(data, it, on):
                    drop(data, it, on)
                    continue
                out = read_item(data, it, result(data, it), ocr, eyes)
                if not HOME:
                    mac_spend(data, (time.time() - began) / 60)
                    began = time.time()
                save(os.path.join(data, "results", it["id"] + ".json"), out)
                print("read", it["id"], out["stage"], sum(len(t.split()) for t in out.get("paras", [])), "words,", len(out.get("fixes") or []), "put right")
                try:
                    push(data, "Words: " + it["id"], on, it)
                except Cancelled:
                    drop(data, it, on)
            finally:
                if on:
                    release(data, it)
    finally:
        if eyes:
            eyes.close()


def read_item(data, it, res, ocr, eyes):
    out = {"id": it["id"], "req": it.get("req"), "photoKey": photo_key(it), "reader": READER, "at": now()}
    paths = [os.path.join(data, p) for p in it["photos"]]
    if [p for p in paths if not os.path.abspath(p).startswith(os.path.abspath(os.path.join(data, "photos")) + os.sep) or not os.path.isfile(p)]:
        return dict(out, stage="error", error="Some of the photos didn’t arrive. Remove this capture and add the photos again.")
    with tempfile.TemporaryDirectory() as work:
        with concurrent.futures.ThreadPoolExecutor(3) as pool:
            pages = [p for one in pool.map(lambda n: look(ocr, paths[n], os.path.join(work, str(n))) if not os.makedirs(os.path.join(work, str(n))) else None, range(len(paths))) for p in one]
        for p in pages:
            if p.get("error"):
                print("  vision:", p["file"], p["error"], file=sys.stderr)
        unknown = lambda words: subprocess.run([ocr, "--unknown"] + words, capture_output=True, text=True, timeout=60).stdout.split()
        ahead = still_to_record(it, res, pages)
        fixes = eyes.review(ahead, unknown, 360 if HOME else min(60 + 25 * len(ahead), 480, (MAC_MINUTES - mac_used(data)) * 60)) if eyes else None
        paras = join_pages(pages, unknown)
    out["pages"] = [{"file": p["file"], "folio": p.get("folio"), "words": sum(len(t.split()) for t in p["paras"])} for p in pages]
    out["check"] = sorted({w for p in pages for w in p["check"]})
    if fixes is not None:                                        # there only when a second look was taken
        out["fixes"] = fixes
    if res.get("stage") == "part" and res.get("script") and res.get("req") == it.get("req"):
        return carry_on(it, res, out, paras)
    if paras:
        return dict(out, stage="words", paras=paras)
    if not pages or any(p.get("error") for p in pages):
        return dict(out, stage="error", error="The photos couldn’t be read. Try again, or retake them.")
    return dict(out, stage="error", error="No words were found in these photos. Try again closer, with more light.")


def carry_on(it, res, out, paras):
    """These pages were read again while their recording was only part done. What has been recorded stays, word for word; from where the
    voice stopped, the new reading takes over."""
    said = [" ".join(p) for p in res["script"]]
    at = resume(" ".join(said), paras)
    if at is None:                                               # no telling where the voice stopped: leave it all as it was
        return dict(res, reader=READER)
    cuts = [len(s) for _, s, _ in passages_of(it, res)[:res.get("made", 0)]]
    if sum(cuts) != sum(map(len, res["script"])):
        return dict(res, reader=READER)
    new = dict(res, pages=out["pages"], check=out["check"], **({"fixes": out["fixes"]} if "fixes" in out else {}), reader=READER, at=out["at"], paras=said + at, cuts=cuts, mixed=True)
    parts = passages_of(it, new)
    done = sum(len(p.split()) for p in said)
    return dict(new, takeKey=take_key(it, parts), of=len(parts), share=round(done / max(1, done + sum(len(p.split()) for p in at)), 3))


def still_to_record(it, res, pages):
    """The pages worth checking closely: all of them, or, when part has been recorded already, those the voice hasn't got to."""
    if not (res.get("stage") == "part" and res.get("script") and res.get("req") == it.get("req")):
        return pages
    left = resume(" ".join(" ".join(p) for p in res["script"]), join_pages(pages))
    left = sum(len(p.split()) for p in left) if left is not None else 0
    for n in range(len(pages), 0, -1):
        if left <= 0:
            return pages[n:]
        left -= sum(len(p.split()) for p in pages[n - 1]["paras"])
    return pages


def resume(said, paras):
    """The part of `paras` that comes after the words `said`, or None if the two can't be matched."""
    key = lambda w: re.sub(r"[^\w]", "", w.replace("’", "'")).lower()
    old = [key(w) for w in said.split()][-400:]
    new = [(n, k, key(w)) for n, p in enumerate(paras) for k, w in enumerate(p.split())]
    runs = [m for m in difflib.SequenceMatcher(None, old, [w for _, _, w in new], autojunk=False).get_matching_blocks() if m.size >= 4]
    if not runs or sum(m.size for m in runs) < len(old) * 0.3 or runs[-1].a + runs[-1].size < len(old) - 30:
        return None
    end = runs[-1].b + runs[-1].size                             # rather a word or two said twice than one left out
    if end >= len(new):
        return []
    n, k, _ = new[end]
    return [" ".join(paras[n].split()[k:])] + paras[n + 1:]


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


def chunks(paras, cuts=()):
    """[(first_sentence_index, [sentence, ...], text)]: whole paragraphs where they fit, else whole sentences.
    `cuts`: how many sentences each passage already recorded has. Those stay as they are, whatever follows them."""
    out, cur, size, idx, text, done, cuts = [], [], 0, 0, "", len(cuts), list(cuts)
    opens = {sum(map(len, paras[:n])) for n in range(len(paras))}        # sentences that begin a paragraph
    def close():
        nonlocal cur, size, text
        if cur:
            out.append((idx - len(cur), cur, text))
        cur, size, text = [], 0, ""
    def full(more):
        if not cuts:
            return cur and size + more > CHUNK
        if len(cur) < cuts[0]:
            return False
        cuts.pop(0)
        return True
    for p in paras:
        if full(sum(len(s) + 1 for s in p)):
            close()
        for k, s in enumerate(p):
            if full(len(s)):
                close()
            text += ("" if not text else "\n\n" if k == 0 else " ") + s
            cur.append(s)
            size += len(s) + 1
            idx += 1
    close()
    if len(out) > done + 1 and len(out[-1][2]) < SCRAP:          # a few last words aren't worth one of the day's requests
        (a, x, one), (b, y, two) = out[-2:]
        out[-2:] = [(a, x + y, one + ("\n\n" if b in opens else " ") + two)]
    return out


def split_up(paras):
    return [sentences(re.sub(r"\s+", " ", p)) for p in paras]


def passages_of(it, res):
    """What is sent to Google for these words, a request each."""
    if it.get("text"):
        return chunks(split_up([p.strip() for p in re.split(r"\n\s*\n", it["text"]) if p.strip()]))
    return chunks(split_up(res.get("paras") or []), res.get("cuts") or ())


def take_key(it, parts):
    """A take is one reading of one text in one voice."""
    return hashlib.sha256("\0".join([MODEL, str(it.get("voice")), style_of(it)] + [t for _, _, t in parts]).encode()).hexdigest()[:16]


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
    while attempt < 4:
        if attempt:
            time.sleep(min(60, 4 * 2 ** attempt))
        attempt += 1
        ALLOW.take()
        req = urllib.request.Request(URL, json.dumps(body).encode(), {"Content-Type": "application/json", "x-goog-api-key": key})
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                reply = json.load(r)
            ALLOW.answered()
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
            if e.code == 429 and ALLOW.refused(detail) and waits < 12:       # it said when to come back: that isn't a failed try
                waits, attempt = waits + 1, 0
        except (urllib.error.URLError, OSError, ValueError) as e:
            print("  gemini", type(e).__name__, e, file=sys.stderr)
            last = "the connection dropped"
    raise Later("Google’s voice service didn’t finish: %s. Tap Try again in a little while." % last)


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


def record(path, text, voice, style):
    """One passage, kept on disk until its whole recording is finished."""
    pcm = ask_gemini(text, voice, style)
    with open(path + ".new", "wb") as f:
        f.write(pcm.tobytes())
    os.replace(path + ".new", path)                              # never leaves half a passage under the real name


def kept(path):
    pcm = array.array("h")
    with open(path, "rb") as f:
        pcm.frombytes(f.read())
    return pcm


def join_parts(parts, paths, timed):
    """Finished passages -> (samples, when each sentence starts)."""
    full, times, rest = array.array("h"), [], array.array("h", bytes(int(RATE * GAP) * 2))
    for n, ((_, sents, _), path) in enumerate(zip(parts, paths)):
        if n:
            full.extend(rest)
        base, pcm = len(full) / RATE, kept(path)
        if path not in timed:
            timed[path] = sentence_times(sents, pcm)
        times += [round(base + t, 2) for t in timed[path]]
        full.extend(pcm)
    return full, times


def first_sentences(split, count):
    out = []
    for p in split:
        if count > 0:
            out.append(p[:count])
        count -= len(p)
    return out


def speak_item(data, it, res, folder, publish, check=lambda: None, passages=None):
    """Record as much as today allows. publish(result) is called after the first group and again at the end; check() before every
    group, and raises Cancelled if the capture is gone. `passages` is filled with the files this recording is made from.
    Returns the passages to forget once everything is safe: none until the recording is whole."""
    paras = [p.strip() for p in re.split(r"\n\s*\n", it["text"]) if p.strip()] if it.get("text") else res.get("paras")
    if not paras:
        if res.get("stage") == "error" and res.get("req") == it["req"]:
            publish(res)
            return []
        raise Stop("There are no words to read yet.")
    voice, style = it.get("voice"), style_of(it)
    if voice not in VOICES:
        raise Stop("Choose a voice first.")
    split = split_up(paras)
    cuts = res.get("cuts") if not it.get("text") else None
    parts, timed = passages_of(it, res), {}
    paths = [part_file(folder, voice, style, text) for _, _, text in parts]
    if passages is not None:
        passages[:] = paths
    key = take_key(it, parts)
    same = res.get("takeKey") == key                             # its name stays the same as it grows, so the app keeps your place in it
    take = res["take"] if same and res.get("take") else re.sub(r"\D", "", str(it["req"]))[-14:]
    whole_before = bool(res.get("audio")) and not res.get("share")   # an earlier complete recording stays until this one is complete
    words = [sum(len(s.split()) for s in sents) for _, sents, _ in parts]
    made = lambda: next((n for n, p in enumerate(paths) if not os.path.isfile(p)), len(paths))
    state = {"res": res, "made": res.get("made", 0) if same else 0}

    def show(**more):
        """Publish what is finished so far, without ever taking back something that could already be played."""
        n, old = made(), state["res"]
        out = {k: old[k] for k in ("photoKey", "pages", "check", "script", "times", "audio", "duration", "voice", "model", "share", "reader", "fixes", "mixed") if k in old}
        if cuts:
            out["cuts"] = cuts
        out.update(id=it["id"], req=it["req"], at=now(), paras=paras, take=take, takeKey=key, made=max(n, state["made"]), of=len(parts), **more)
        if n == len(parts) or (n > state["made"] and not whole_before):
            full, times = join_parts(parts[:n], paths, timed)
            audio = "audio/%s-%s%s.m4a" % (it["id"], take, "" if n == len(parts) else "-p%d" % n)
            encode(full, os.path.join(data, audio))
            last = old.get("audio")
            if last and last != audio and re.fullmatch(r"audio/[a-z0-9-]+\.m4a", last):
                if os.path.exists(os.path.join(data, last)):
                    os.remove(os.path.join(data, last))
                git(data, "rm", "-q", "--cached", "--sparse", "--ignore-unmatch", "--", last, check=False)   # on GitHub old audio is never downloaded
            out.update(audio=audio, script=first_sentences(split, len(times)), times=times, duration=round(len(full) / RATE, 1), voice=voice, model=MODEL,
                       share=round(sum(words[:n]) / max(1, sum(words)), 3))
        if n == len(parts):
            out["stage"] = "done"
            for k in ("share", "made", "of", "next", "take", "takeKey", "cuts"):    # the next reading of these pages is a new take, under a new name
                out.pop(k, None)
        state["res"], state["made"] = out, max(n, state["made"])
        publish(out)

    started, trouble = made(), None
    ALLOW.probe = bool(it.get("ask")) and not ALLOW.room()       # "Try now" was tapped: let one request test whether the limit has moved
    while not trouble:
        todo = [n for n, p in enumerate(paths) if not os.path.isfile(p)]
        room = 1 if ALLOW.probe else ALLOW.room()
        if not todo or not room:
            break
        check()                                                  # requests are scarce: none for something nobody wants any more
        with concurrent.futures.ThreadPoolExecutor(WORKERS) as pool:
            jobs = [pool.submit(record, paths[n], parts[n][2], voice, style) for n in todo[:min(room, GROUP)]]
        trouble = next((j.exception() for j in jobs if j.exception()), None)
        ALLOW.probe = False
        if not trouble and made() < len(parts) and ALLOW.room() and not state["res"].get("audio"):
            show(stage="part")                                   # something to play while the rest is recorded
    if trouble and not isinstance(trouble, Later):
        raise trouble
    if trouble and not isinstance(trouble, DayLimit) and made() == started:
        raise trouble                                            # nothing gained: say so, rather than trying for ever
    show(stage="part", next=ALLOW.next_run())
    return set(paths) if made() == len(parts) else []


def speak(data, on, folder=None):
    folder = folder or tempfile.mkdtemp()
    os.makedirs(folder, exist_ok=True)
    for p in glob.glob(os.path.join(folder, "*")):
        if p.endswith(".new") or time.time() - os.path.getmtime(p) > 14 * 86400:
            os.remove(p)
    ALLOW.open(data)
    for it in items(data):
        latest = result(data, it)
        if not wants_voice(it, latest) and not (latest.get("stage") == "part" and latest.get("req") == it.get("req") and ALLOW.room()):
            continue

        def publish(out):
            nonlocal latest
            latest = out
            save(os.path.join(data, "results", it["id"] + ".json"), out)
            ALLOW.keep()
            print("speak", it["id"], out["stage"], out.get("duration", ""), "%s/%s" % (out["made"], out["of"]) if out.get("of") else "", out.get("next") or "", out.get("error", ""))
            push(data, "Voice: " + it["id"], on, it)

        def check():
            if cancelled(data, it, on):
                raise Cancelled

        finished, passages, error = [], [], None
        try:
            try:
                finished = speak_item(data, it, latest, folder, publish, check, passages)
            except Cancelled:
                raise
            except Stop as e:
                error = str(e)
            except Exception as e:                               # one bad item must not strand the rest
                print("  ", type(e).__name__, e, file=sys.stderr)
                error = "Something went wrong while making this recording. Tap Try again."
            if error:
                publish(dict({k: v for k, v in latest.items() if k != "next"}, id=it["id"], req=it["req"], stage="error", error=error, at=now()))
        except Cancelled:
            drop(data, it, on)
            finished = [p for p in passages if os.path.isfile(p)]
        for p in finished:                                       # the recording is safe now; recording these pages again starts fresh
            os.remove(p)


def tell(**facts):
    line = "".join("%s=%s\n" % (k, str(v).lower()) for k, v in facts.items())
    sys.stdout.write(line)
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write(line)


def main():
    a = argparse.ArgumentParser()
    a.add_argument("stage", choices=("plan", "wait", "read", "speak")); a.add_argument("data")
    a.add_argument("--ocr"); a.add_argument("--push", action="store_true"); a.add_argument("--parts")
    a = a.parse_args()
    if a.stage == "plan":
        all_ = [(i, result(a.data, i)) for i in items(a.data)]
        r = any(wants_reading(i, x) for i, x in all_)
        s = any(wants_voice(i, x) for i, x in all_)
        tell(read=r, speak=s)
    elif a.stage == "wait":
        tell(read=wait(a.data))
    elif a.stage == "read":
        read(a.data, a.ocr or "./ocr", a.push)
    else:
        speak(a.data, a.push, a.parts)


if __name__ == "__main__":
    main()
