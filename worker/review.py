"""The second pair of eyes: goes back to the photo wherever ocr.swift's reading is doubtful.

A small open model that can see (Qwen3-VL, Apache-2.0) runs on the same Mac through llama.cpp, so no page leaves the machine:
  1. it is shown a picture of each doubtful line: one with a word no dictionary knows, one where Apple's quick reader (which makes other mistakes than
     the careful one) or one of the four careful readings saw other letters, and any print that nobody read;
  2. a correction is made only if another reading agrees, or if asked again, with both versions, it still picks that one. It never rewrites: what the author wrote stays, oddities included.
Without the model (not downloaded, won't start, out of time) the words simply stay as ocr.swift left them.
"""
import base64, collections, concurrent.futures, difflib, hashlib, json, os, re, shutil, socket, subprocess, sys, tempfile, threading, time, urllib.request

# Measured on GitHub's Mac (5 cores, no real graphics chip), 2027-01-01: on the processor about 3.5 s a line; on the graphics chip
# 2-3 times slower. The 8B model is twice as slow again; the 2B one makes lines up.
SPEED = "-ngl 99" if os.environ.get("TP_HOME") else "-ngl 0 --no-mmproj-offload -dev none -t 5"      # a real Mac's graphics chip is the fast one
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

    def printed(self, image, a, b):
        """Is it b that the picture shows, and not a? Asked both ways round, since small models favour one side. (Asked without the picture, which of
        the two makes sense, this model only guesses.)"""
        ask = lambda x, y: self.ask("Which of these is printed in the middle line of this strip from a book?\nA: %s\nB: %s\nReply with the letter only." % (x, y), image, most=3, kind="choose")[:1].upper()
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


def quirk(ours, theirs):
    """Is the difference only the quick reader's way of misreading clean print? It takes a for 2, s for 8, ? for P, a comma for g, m for rn."""
    def key(w):
        w = re.sub(r"[^\w\]!|(]", "", w.lower()).translate(str.maketrans({"2": "a", "8": "s", "5": "s", "0": "o", "(": "o", "1": "i", "l": "i", "j": "i", "!": "i", "]": "i", "|": "i"}))
        return re.sub(r"rn|ni|iii|in", "m", w).replace("fm", "fin").replace("m", "n")
    a, b = key(ours), key(theirs)
    return a == b or (not ours[-1:].isalnum() and len(b) == len(a) + 1 and b[:-1] == a and b[-1] in "gp9i")


def alike(x, y):
    return difflib.SequenceMatcher(None, x, y, autojunk=False).ratio()


def settle(eyes, line, unknown, before, after):
    """One line, looked at again. Returns (line, [[was, now]], the words the picture bears out)."""
    seen, text, fixed = eyes.line(line["image"]), line["text"], []
    if alike(bare(seen), bare(text)) < 0.6:                       # it copied out some other line, or made one up
        return text, fixed, set()
    todo, words = changes(text, seen)
    sure = len(todo) == 1 and len(words) > 5                      # the two agree on all the rest of the line
    ours = collections.Counter(bare(w) for w in text.split())
    others = [collections.Counter(bare(w) for w in o.split()) - ours for o in line["others"] + [line.get("witness") or ""]]      # what they saw and we didn't
    for i, j, put in reversed(todo):
        was, now = words[i:j], put
        if len(now) > len(was) + 2 or len(was) > len(now) + 2:    # a slip is a word or two. More, and it has read on into another line, or stopped short
            continue
        a, b = bare("".join(was)), bare("".join(now))
        if now and len(b) < len(a) - 2 and (a.startswith(b) or a.endswith(b)):
            continue                                              # only a piece of what is there: "the" for "remembrance—the"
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
        if edge and len(now) > len(was) and {bare(w) for w in now} & {bare(w) for w in (before[-4:] if i == 0 else []) + (after[:4] if j == len(words) else [])}:
            continue                                              # it read on into the next line
        if not (bad_was or backed and was):                       # its word against ours: ask it again, the other way
            a, b = max(0, i - 2), j + 2
            if not eyes.printed(line["image"], " ".join(words[a:b]), " ".join(words[a:i] + now + words[j:b])):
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

    def plainly():                                                # no dictionary has ours, and the quick reader saw a real word much like it
        for p in pages:
            for l in p["lines"]:
                ws, o = l["text"].split(), l.get("witness") or ""
                for i, j, now in changes(l["text"], o)[0]:
                    if j - i != 1 or len(now) != 1 or not (w := re.search(r"[^\W\d_]{4,}", now[0])):
                        continue
                    was, new = re.search(r"[^\W\d_]*", ws[i].lstrip("\"'(")).group(), w.group()
                    if len(was) > 3 and abs(len(was) - len(new)) < 2 and count[was] == 1 and unknown([was]) and not unknown([new]) and alike(was.lower(), new.lower()) >= 0.7 and not quirk(was, new):
                        if swap(p, l["text"], ws[i], ws[i].replace(was, new)):
                            l["text"] = l["text"].replace(was, new)
                            fixes.append([was, new])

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

    def disputed(sure):                                           # another reading saw other letters. `sure`: ones that make a word, as ours may not
        for p in pages:
            for k, l in enumerate(p["lines"]):
                ws, hit = l["text"].split(), False
                for o in l["others"] + [l.get("witness") or ""]:
                    if letters(o) == letters(l["text"]) or len(letters(o)) < len(letters(l["text"])) * 0.7:
                        continue
                    for i, j, now in changes(l["text"], o)[0]:
                        was = " ".join(ws[i:j])
                        if not now or j - i > 2 or letters(was) == letters("".join(now)) or quirk(was, " ".join(now)):
                            continue
                        word = all(re.sub(r"^\W+|\W+$", "", w).isalpha() and len(bare(w)) > 1 for w in now) and not unknown(now, 1)
                        hit = hit or (word if sure else len(letters("".join(now))) > 2)
                if hit:
                    look(p, k)

    at = []
    for step in (plainly, passed_over, strange, lambda: disputed(True), lambda: disputed(False)):
        step()
        at.append(len(seen))
    say("looked at %d lines, %d for odd words and %d for disputes over real ones; put %d right, in %d s%s; spent" % (at[4], at[2], at[3] - at[2], len(fixes), limit - (end - time.time()), "" if left() else ", all there was"), eyes.spent)
    return fixes


def restore(page, m, eyes, unknown):
    """There is print between two lines where nothing was read."""
    found = eyes.line(m["image"])
    words, a, b = found.split(), m["after"].split(), m["before"].split()
    if not 0 < len(words) < 16 or unknown(words) or not bare(found) or m["after"].endswith("-"):
        return False
    if max(alike(bare(found), bare(m["after"])), alike(bare(found), bare(m["before"]))) > 0.6 or [bare(w) for w in words] in ([bare(w) for w in a[-len(words):]], [bare(w) for w in b[:len(words)]]):
        return False                                              # it copied a neighbour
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
            if os.environ.get("TP_HOME") and not shutil.which("llama-server"):
                raise RuntimeError("llama.cpp is not installed")  # nothing gets installed on the owner's Mac unasked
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
