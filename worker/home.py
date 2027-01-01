#!/usr/bin/env python3
"""The owner's own Mac, reading new captures. A LaunchAgent (sites.joe-ray.transponder) keeps this running; home-setup.sh installs and removes it.

Every few seconds it asks GitHub whether the library has changed. When there are photos to read it says so (claim), reads them with the same engine the
workflow uses, and puts the words in the library. The workflow waits for that (`transponder.py wait`) and only reads them itself when this Mac is off,
asleep or stuck. Nothing is sent to Google from here.
Everything lives in ~/Library/Application Support/Transponder: app/ and data/ (checkouts), model/, ocr, log.txt. The log holds ids and counts, never words.
"""
import hashlib, os, subprocess, sys, time

ROOT = os.environ.get("TP_ROOT") or os.path.expanduser("~/Library/Application Support/Transponder")
APP, DATA, OCR, LOG = (os.path.join(ROOT, n) for n in ("app", "data", "ocr", "log.txt"))
EVERY, TRIES = 20, 2
os.environ.update(TP_HOME="1", TP_EYES=os.path.join(ROOT, "model"), GIT_TERMINAL_PROMPT="0", GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=15",
                  GIT_AUTHOR_NAME="Transponder (home)", GIT_AUTHOR_EMAIL="41898282+github-actions[bot]@users.noreply.github.com",
                  GIT_COMMITTER_NAME="Transponder", GIT_COMMITTER_EMAIL="41898282+github-actions[bot]@users.noreply.github.com")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import transponder as tp


def say(*a):
    if os.path.exists(LOG) and os.path.getsize(LOG) > 1_000_000:
        os.replace(LOG, LOG + ".old")
    with open(LOG, "a") as f:
        print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, file=f)


def engine():
    """The newest engine, compiled. If it changed, start afresh with it: launchd brings this program straight back."""
    before = tp.git(APP, "rev-parse", "HEAD").stdout
    tp.refresh(APP)
    if tp.git(APP, "rev-parse", "HEAD").stdout != before:
        say("new engine")
        sys.exit(0)
    source = os.path.join(APP, "worker", "ocr.swift")
    with open(source, "rb") as f:
        mark = hashlib.sha256(f.read()).hexdigest()
    if not os.path.isfile(OCR) or not os.path.isfile(OCR + ".of") or open(OCR + ".of").read() != mark:
        subprocess.run(["swiftc", "-O", source, "-o", OCR + ".new"], check=True, capture_output=True, timeout=300)
        os.replace(OCR + ".new", OCR)
        with open(OCR + ".of", "w") as f:
            f.write(mark)


def recording():
    """Is the workflow recording just now? It writes to the same file as a second reading of a half-recorded capture would. Unsure counts as yes."""
    def ask(path, q):
        return subprocess.run(["gh", "api", "repos/joe-ray-sites/transponder-data/actions/" + path, "-q", q], check=True, capture_output=True, text=True, timeout=30).stdout.split()
    try:
        return any(ask("runs/%s/jobs" % run, '.jobs[] | select(.name == "speak" and .status == "in_progress") | .id') for run in ask("runs?status=in_progress", ".workflow_runs[].id"))
    except (OSError, subprocess.SubprocessError):
        return True


def main():
    say("started")
    subprocess.Popen(["caffeinate", "-s", "-w", str(os.getpid())])      # awake for as long as this runs, but only when plugged in
    seen, tried = None, {}
    while True:
        try:
            tip = tp.git(DATA, "ls-remote", "origin", "refs/heads/main").stdout.split("\t")[0]
            if tip and tip != seen:
                tp.refresh(DATA)
                todo, later = [], False
                for it in tp.items(DATA):
                    res, key = tp.result(DATA, it), (it["id"], tp.photo_key(it), it.get("req"))
                    if not tp.wants_reading(it, res) or tried.get(key, 0) >= TRIES:
                        continue                                 # twice without success: GitHub's Mac has a go
                    if res.get("stage") == "part" and recording():
                        later = True
                        continue
                    todo.append((it["id"], key))
                if todo:
                    engine()
                    began = time.time()
                    for _, key in todo:
                        tried[key] = tried.get(key, 0) + 1
                    say("reading", *[i for i, _ in todo])
                    tp.read(DATA, OCR, True, [i for i, _ in todo])
                    say("done in", round(time.time() - began), "s")
                    continue                                     # look again at once: more may have come meanwhile
                seen = None if later else tip
        except (Exception, SystemExit) as e:
            if isinstance(e, SystemExit) and not e.code:
                raise
            say("trouble:", type(e).__name__, (getattr(e, "stderr", "") or str(e))[-300:].replace("\n", " "))
            time.sleep(40)
        time.sleep(EVERY)


if __name__ == "__main__":
    main()
