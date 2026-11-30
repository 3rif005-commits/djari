#!/bin/sh
# Share Djari from this computer: the built app, without a password, on a temporary
# public address (Cloudflare quick tunnel). The link works while this computer is on.
#   sh deploy/share.sh         start (prints the link)
#   DJARI_PASSWORD=… sh deploy/share.sh   the same, behind a password
#   sh deploy/share.sh stop    stop
#   sh deploy/share.sh app     rebuild and restart the app only: the link stays the same
set -e
cd "$(dirname "$0")/.."
D="$HOME/djari-share"; mkdir -p "$D/workspace/files" "$D/home"
stop_app() {
  pid=$(ss -ltnp | grep ":7860 " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  [ -n "$pid" ] && kill "$pid" || true
  for i in $(seq 1 20); do ss -ltn | grep -q ":7860 " || return 0; sleep 0.5; done
}
start_app() {
  DJARI_WORKSPACE="$D/workspace" DJARI_HOME="$D/home" DJARI_PORT=7860 DJARI_STATIC=dist \
  setsid nohup npx tsx server/index.ts > "$D/server.log" 2>&1 &
  for i in $(seq 1 60); do curl -sf http://localhost:7860/api/agent > /dev/null && return 0; sleep 1; done
  echo "The app didn't start: see $D/server.log"; exit 1
}
if [ "$1" = "stop" ]; then
  # Found by what they run (setsid starts them under another process number).
  pkill -f "[c]loudflared tunnel.*--url http://localhost:7860" || true
  stop_app; echo "Stopped."; exit 0
fi
if [ "$1" = "app" ]; then
  npm run build > /dev/null; stop_app; start_app
  echo "App restarted; the link is unchanged: $(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$D/tunnel.log" | head -1)"; exit 0
fi
# The sample files of the user guide (kept if already there).
cp --update=none demo/kit/livres_2026-08.csv demo/kit/livres_2026-09.csv demo/kit/livres_2026-10.xlsx \
  fixtures/k7/clients_prod.csv fixtures/k7/clients_formation.csv fixtures/k7/header_row3.csv "$D/workspace/files/"
npm run build > /dev/null
stop_app; start_app
setsid nohup cloudflared tunnel --no-autoupdate --url http://localhost:7860 > "$D/tunnel.log" 2>&1 &
for i in $(seq 1 30); do URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$D/tunnel.log" | head -1); [ -n "$URL" ] && break; sleep 1; done
echo "Link:     $URL"
[ -n "$DJARI_PASSWORD" ] && echo "Password: $DJARI_PASSWORD" || true
