"""The second pair of eyes. ocr.swift reads what the letters look like; this reads for sense, and goes back to the photo wherever something is odd.

A small open model that can see (Qwen3-VL, Apache-2.0) runs on the same Mac through llama.cpp, so no page leaves the machine:
  1. it reads each page and points at places that make no sense;
  2. it is shown the picture of each such line, and of every line with a word no dictionary knows or where the four readings saw different words;
  3. a correction is made only if the picture shows it and the words fit. It never rewrites: what the author wrote stays, oddities included.
Without the model (not downloaded, won't start, out of time) the words simply stay as ocr.swift left them.
"""
import base64, collections, concurrent.futures, difflib, hashlib, json, os, re, shutil, socket, subprocess, sys, tempfile, threading, time, urllib.request

# Measured on GitHub's Mac (5 cores, no real graphics chip), 2027-01-01: on the processor about 6 s a line and 18 s a page; on the graphics chip
# 2-3 times slower. The 8B model is twice as slow again; the 2B one makes lines up.
SPEED = "-ngl 0 --no-mmproj-offload -dev none -t 5"
# The exact files, checked after download. https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF
HUB = "https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/1cd86afb9a95c410a6038ab3b40d8b578c892266/"
FILES = (("Qwen3VL-4B-Instruct-Q4_K_M.gguf", "66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a"),
         ("mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf", "30ba2c7dd3127a4561b6cba9d13d0f711c91bdb38742e2f56d73c8cb596bd06d"))


def bare(w):
    return re.sub(r"[^\w]", "", w.replace("’", "'")).lower()


def say(*a):
    print("  review:", *a, file=sys.stderr, flush=True)


class Eyes:
    """llama-server with a model that can see."""

    def __init__(self, server, model, eyes):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.log, self.spent = tempfile.TemporaryFile(), {}       # spent: [asked, tokens read, seconds, tokens written, seconds]
        self.run = subprocess.Popen([server, "-m", model, "--mmproj", eyes, "-c", "4096", "-np", "1", "--host", "127.0.0.1",
                                     "--port", str(self.port)] + SPEED.split(), stdout=self.log, stderr=self.log)
        for _ in range(180):
            if self.run.poll() is not None:
                break
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/health" % self.port, timeout=2) as r:
                    if r.status == 200:
                        return
            except OSError:
                time.sleep(0.5)
        self.close()
        raise RuntimeError("the model did not start")

    def close(self):
        self.run.terminate()
        try:
            self.run.wait(10)
        except subprocess.TimeoutExpired:
            self.run.kill()

    def ask(self, text, image=None, schema=None, most=60, kind="look"):
        content = [{"type": "text", "text": text}]
        if image:
            with open(image, "rb") as f:
                content.append({"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(f.read()).decode()}})
        body = {"messages": [{"role": "user", "content": content}], "temperature": 0, "max_tokens": most}
        if schema:
            body["response_format"] = {"type": "json_schema", "json_schema": {"name": "answer", "strict": True, "schema": schema}}
        req = urllib.request.Request("http://127.0.0.1:%d/v1/chat/completions" % self.port, json.dumps(body).encode(), {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as r:
            got = json.load(r)
        t, s = got.get("timings") or {}, self.spent.setdefault(kind, [0, 0, 0, 0, 0])
        for n, v in enumerate((1, t.get("prompt_n", 0), t.get("prompt_ms", 0) / 1000, t.get("predicted_n", 0), t.get("predicted_ms", 0) / 1000)):
            s[n] += v
        return got["choices"][0]["message"]["content"].strip()

    def line(self, image):
        t = self.ask("Copy out the middle line of this strip from a printed book exactly as printed, even if it starts or ends inside a word. Reply with the line only.", image)
        return re.sub(r"\s+", " ", t.replace("“", '"').replace("”", '"').replace("‘", "'").replace("’", "'")).strip()

    ODD = {"type": "object", "properties": {"slips": {"type": "array", "maxItems": 5, "items": {"type": "object", "properties": {"text": {"type": "string", "maxLength": 50}, "fix": {"type": "string", "maxLength": 50}},
           "required": ["text", "fix"]}}}, "required": ["slips"]}

    def odd(self, page):
        """[(words, what they probably were)]: places in a page that look like a scanner's slip."""
        t = self.ask("Below is a page scanned from a printed book. Here and there the scanner may have misread a letter or two, so that a wrong word stands in the text, or dropped a word, "
                     "so that a sentence breaks off or makes no sense. List only those places: \"text\" is three or four words copied from the page with the mistake in them, \"fix\" the same words put right. "
                     "Names, British or old spelling, abbreviations, punctuation and unusual style are not mistakes. Most pages have none or one; then the list is empty or has one entry.\n\n" + page,
                     schema=self.ODD, most=110, kind="sense")
        try:
            return [(s["text"], s["fix"]) for s in json.loads(t)["slips"]]
        except ValueError:                                        # cut off: keep the whole entries
            return re.findall(r'"text"\s*:\s*"([^"]+)"\s*,\s*"fix"\s*:\s*"([^"]+)"', t)

    def better(self, a, b):
        """Does b make better sense than a? Asked both ways round, since small models favour one side."""
        ask = lambda x, y: self.ask("Two readings of the same words from a printed book. One has a scanner's mistake in it.\nA: %s\nB: %s\nWhich is right? Reply with the letter only." % (x, y), most=3, kind="choose")[:1].upper()
        return ask(a, b) == "B" and ask(b, a) == "A"


def spot(words, line):
    """Where in the page's words a line sits: (start, end), or None."""
    want = [bare(w) for w in line.split()]
    have = [bare(w) for w in words]
    if not want:
        return None
    best = (0, 0)
    for i in range(max(1, len(have) - len(want) + 1)):
        n = sum(a == b for a, b in zip(want, have[i:i + len(want)]))
        if n > best[0]:
            best = (n, i)
    n, i = best
    return (i, min(len(words), i + len(want))) if n >= max(2, len(want) * 0.5) or n == len(want) else None


def changes(line, seen):
    """[(from, to, put)] in words of `line`: where another reading differs in letters, not just in marks."""
    a, b = line.split(), seen.split()
    ops = difflib.SequenceMatcher(None, [bare(w) for w in a], [bare(w) for w in b], autojunk=False).get_opcodes()
    return [(i, j, b[k:l]) for t, i, j, k, l in ops if t != "equal"], a


def alike(x, y):
    return difflib.SequenceMatcher(None, x, y, autojunk=False).ratio()


def settle(eyes, line, unknown, before, after):
    """One line, looked at again. Returns (line, [[was, now]], the words the picture bears out)."""
    seen, text, fixed = eyes.line(line["image"]), line["text"], []
    if alike(bare(seen), bare(text)) < 0.6:                       # it copied out some other line, or made one up
        return text, fixed, set()
    todo, words = changes(text, seen)
    sure = len(todo) == 1 and len(words) > 5                      # the two agree on all the rest of the line
    others = [set(bare(w) for w in o.split()) for o in line["others"]]
    for i, j, put in reversed(todo):
        was, now = words[i:j], put
        edge = i == 0 or j == len(words)                          # words cut at the ends of a line belong to the joining of lines: leave those
        backed = bool(now) and all(any(bare(w) in o for o in others) for w in now)
        bad_was, bad_now = unknown(was), unknown(now, 1)
        if bad_now and not backed or not now and not (bad_was and len("".join(was)) < 4):
            continue
        if not was and not (backed or sure):
            continue
        if was and not backed and not sure and alike(bare("".join(was)), bare("".join(now))) < 0.4:
            continue
        if edge and not (sure and not was) and (not was or len(was) != len(now) or (was[-1].endswith("-") != now[-1].endswith("-"))):
            continue
        if edge and not was and [bare(w) for w in now] in ([bare(w) for w in before[-len(now):]], [bare(w) for w in after[:len(now)]]):
            continue                                              # it read on into the next line
        if not bad_was or not was:                     # both are real words: which makes sense?
            left, right = before + words[:i], words[j:] + after
            whole = lambda mid: " ".join(left[-9:] + mid + right[:9])
            if not eyes.better(whole(was), whole(now)):
                continue
        if was and now:                                           # keep the marks the line had, unless it had none
            tail = re.search(r"[^\w]*$", was[-1]).group()
            now = now[:-1] + [re.sub(r"[^\w]*$", "", now[-1]) + (tail or re.search(r"[^\w]*$", now[-1]).group())]
        words[i:j] = now
        if not was:                                               # a word that had been skipped: name it by its neighbour
            was, now = ([words[i - 1]], [words[i - 1]] + now) if i else ([words[i + len(now)]], now + [words[i + len(now)]])
        fixed.append([" ".join(was), " ".join(now)])
    return " ".join(words), fixed, {bare(w) for w in seen.split()}


def review(pages, eyes, dictionary, limit):
    """Correct pages in place, the likeliest slips first, for as long as `limit` seconds allow. Returns [[was, now], ...]."""
    end, memo, fixes, seen = time.time() + limit, {}, [], set()
    left = lambda: time.time() < end
    letters = lambda t: re.sub(r"[\W_]", "", t).lower()
    plain = lambda t: [w for w in re.findall(r"[^\W\d_]+(?:'[^\W\d_]+)*", t) if "'" not in w and len(w) > 2 and w.isascii()]
    count = collections.Counter(w for p in pages for l in p["lines"] for w in plain(l["text"]))

    def unknown(words, spare=0):
        """Those no dictionary has. With `spare`, a word seen more than that many times in these pages counts as known: a name."""
        ws = [re.sub(r"^\W+|\W+$", "", w) for w in " ".join(words).replace("—", " ").replace("-", " ").split()]
        ws = [w for w in ws if len(w) > 1 and w.isascii()]
        new = [w for w in ws if w not in memo]
        if new:
            bad = set(dictionary(new))
            memo.update({w: w in bad for w in new})
        return [w for w in ws if memo[w] and not (spare and count[w] >= spare)]

    def look(p, k):
        """Look at a line again, and put right what the picture shows to be wrong."""
        ls = p["lines"]
        if (id(p), k) in seen or not ls[k].get("image") or len(ls[k]["text"].split()) < 2 or not left():
            return
        seen.add((id(p), k))
        try:
            _, found, there = settle(eyes, ls[k], unknown, ls[k - 1]["text"].split() if k else [], ls[k + 1]["text"].split() if k + 1 < len(ls) else [])
        except Exception as e:
            return say("look", type(e).__name__, e)
        for c in [c for c in p["check"] if bare(c) in there and c in plain(ls[k]["text"])]:
            for q in pages:                                       # an odd word that is there in the picture too is the author's: "godsister"
                q["check"] = [x for x in q["check"] if x != c]
        for was, now in found:
            if swap(p, ls[k]["text"], was, now):
                fixes.append([was, now])

    def passed_over():                                            # whole lines nobody read, mostly a last word on its own
        for p in pages:
            for m in p.get("missed", []):
                try:
                    if left() and restore(p, m, eyes, unknown):
                        fixes.append(["", m["found"]])
                except Exception as e:
                    say("missed", type(e).__name__, e)

    def strange():                                                # words no dictionary has; a capital and a second appearance make it a name
        odd, had = set(unknown(list(count))), set()
        for p in pages:
            for k, l in enumerate(p["lines"]):
                new = {w for w in plain(l["text"]) if w in odd and w not in had and (w[0].islower() or count[w] == 1)}
                if new:
                    had |= new
                    look(p, k)

    def senseless():                                              # real words in the wrong place: "mere omen" for "mere women"
        late = 0
        for p in pages:
            if sum(len(t.split()) for t in p["paras"]) < 30:
                continue
            if not left():
                late += 1
                continue
            flat = [(bare(w), k) for k, l in enumerate(p["lines"]) for w in l["text"].split()]
            try:
                places = eyes.odd("\n\n".join(p["paras"]))
            except Exception as e:
                say("sense", type(e).__name__, e)
                continue
            for text, fix in places:
                want = [bare(w) for w in text.split()]
                if not want or letters(text) == letters(fix):
                    continue
                n, at = max(((sum(a == b for a, (b, _) in zip(want, flat[i:])), -i) for i in range(len(flat))), default=(0, 0))
                if n >= max(min(2, len(want)), len(want) * 0.7):
                    for k in sorted({k for _, k in flat[-at:-at + len(want)]}):
                        look(p, k)
        return late

    def disputed():                                               # another reading saw other letters, and they are words too
        for p in pages:
            for k, l in enumerate(p["lines"]):
                if any(letters(o) != letters(l["text"]) and o.isascii() and any(now and not unknown(now) for _, _, now in changes(l["text"], o)[0]) for o in l["others"]):
                    look(p, k)

    passed_over()
    strange()
    first = len(seen)
    late = senseless()
    second = len(seen)
    disputed()
    say("looked at %d + %d + %d lines, put %d right, in %d s; %d pages not read for sense; spent" % (first, second - first, len(seen) - second, len(fixes), limit - (end - time.time()), late), eyes.spent)
    return fixes


def restore(page, m, eyes, unknown):
    """There is print between two lines where nothing was read."""
    found = eyes.line(m["image"])
    words, a, b = found.split(), m["after"].split(), m["before"].split()
    if not 0 < len(words) < 16 or unknown(words) or not bare(found) or m["after"].endswith("-"):
        return False
    if max(alike(bare(found), bare(m["after"])), alike(bare(found), bare(m["before"]))) > 0.6 or [bare(w) for w in words] in ([bare(w) for w in a[-len(words):]], [bare(w) for w in b[:len(words)]]):
        return False                                              # it copied a neighbour
    if not eyes.better(" ".join(a[-9:] + b[:9]), " ".join(a[-9:] + words + b[:9])):
        return False
    for n, para in enumerate(page["paras"]):
        have = para.split()
        at = spot(have, m["after"])
        if at and bare(have[at[1] - 1]) == bare(a[-1]):
            page["paras"][n] = " ".join(have[:at[1]] + words + have[at[1]:])
            m["found"] = found
            return True
    return False


def swap(page, line, was, now):
    """Put a correction made in a line into the paragraph that line became part of."""
    if not was:
        return False
    for n, para in enumerate(page["paras"]):
        words = para.split()
        at = spot(words, line)
        if not at:
            continue
        w = was.split()
        for i in range(max(0, at[0] - 1), at[1] + 1):
            if [bare(x) for x in words[i:i + len(w)]] == [bare(x) for x in w]:
                words[i:i + len(w)] = [now]
                page["paras"][n] = " ".join(words)
                page["check"] = [c for c in page["check"] if c in re.findall(r"[^\W\d_]+", " ".join(page["paras"]))]
                return True
    return False


class Setup:
    """Gets the model ready in the background. Only on GitHub's Mac (or with TP_EYES=folder): it is a 6 GB download."""

    def __init__(self):
        self.eyes, self.began = None, time.time()
        self.folder = os.environ.get("TP_EYES") or (os.path.join(os.environ["RUNNER_TEMP"], "eyes") if os.environ.get("RUNNER_TEMP") and sys.platform == "darwin" else "")
        self.job = threading.Thread(target=self.prepare, daemon=True)
        if self.folder:
            self.job.start()

    def prepare(self):
        try:
            os.makedirs(self.folder, exist_ok=True)
            def program():
                if not shutil.which("llama-server"):
                    subprocess.run(["brew", "install", "-q", "llama.cpp"], check=True, stdout=subprocess.DEVNULL, timeout=300, env=dict(os.environ, HOMEBREW_NO_AUTO_UPDATE="1"))
            with concurrent.futures.ThreadPoolExecutor(3) as pool:
                for job in [pool.submit(program)] + [pool.submit(self.fetch, *f) for f in FILES]:
                    job.result()
            self.eyes = Eyes(shutil.which("llama-server"), *[os.path.join(self.folder, name) for name, _ in FILES])
            say("ready after", round(time.time() - self.began), "s")
        except Exception as e:
            say("going without:", type(e).__name__, e)

    def fetch(self, name, sha):
        path = os.path.join(self.folder, name)
        if os.path.isfile(path):
            return
        subprocess.run(["curl", "-fsSL", "--retry", "3", "--max-time", "400", "-o", path + ".new", HUB + name], check=True)
        sums = hashlib.sha256()
        with open(path + ".new", "rb") as f:
            for block in iter(lambda: f.read(1 << 22), b""):
                sums.update(block)
        if sums.hexdigest() != sha:
            os.remove(path + ".new")
            raise RuntimeError(name + " is not the file it should be")
        os.replace(path + ".new", path)

    def review(self, pages, dictionary, limit):
        """[[was, now], ...], or None if there was no second look."""
        if not self.folder or limit < 20:
            return None
        self.job.join(300)
        if not self.eyes:
            return None
        try:
            return review(pages, self.eyes, dictionary, limit)
        except Exception as e:                                    # a check that fails must never cost the words themselves
            say("stopped:", type(e).__name__, e)
            return None

    def close(self):
        if self.eyes:
            self.eyes.close()
