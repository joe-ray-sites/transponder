#!/bin/bash
# Sets this Mac up to read Transponder's photos (see home.py), or takes that away again:   home-setup.sh install | remove
# Needs Xcode's command line tools, gh (signed in), an SSH key GitHub knows, and llama.cpp; the model's two files (review.py names them) go in model/.
set -euo pipefail
ROOT="$HOME/Library/Application Support/Transponder"
NAME=sites.joe-ray.transponder
PLIST="$HOME/Library/LaunchAgents/$NAME.plist"
launchctl bootout "gui/$UID/$NAME" 2>/dev/null || true
case "${1:-}" in
install)
  mkdir -p "$ROOT/model"
  [ -d "$ROOT/app" ] || git clone -q --filter=blob:none git@github.com:joe-ray-sites/transponder.git "$ROOT/app"
  if [ ! -d "$ROOT/data" ]; then
    git clone -q --filter=blob:none --sparse git@github.com:joe-ray-sites/transponder-data.git "$ROOT/data"
    git -C "$ROOT/data" sparse-checkout set items results photos
  fi
  cat > "$PLIST" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$NAME</string>
  <key>ProgramArguments</key><array><string>/usr/bin/python3</string><string>-B</string><string>$ROOT/app/worker/home.py</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>20</integer>
  <key>StandardOutPath</key><string>$ROOT/last-run.txt</string>
  <key>StandardErrorPath</key><string>$ROOT/last-run.txt</string>
</dict>
</plist>
P
  sleep 1
  launchctl bootstrap "gui/$UID" "$PLIST"
  echo "This Mac now reads Transponder's photos. Log: $ROOT/log.txt" ;;
remove)
  rm -f "$PLIST"
  echo "Stopped. GitHub's Mac reads from now on. The folder $ROOT can be deleted." ;;
*) echo "home-setup.sh install | remove"; exit 1 ;;
esac
