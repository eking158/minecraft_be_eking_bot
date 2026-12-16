#!/usr/bin/env bash
# Drive the bots that run under manager.js without the web login.
#   botctl.sh list                      running bots: alias, pid, internal port
#   botctl.sh cmd <alias> '<!command>'  send a terminal/console line, print replies (JSON)
#   botctl.sh status <alias>            /api/status (JSON)
#   botctl.sh get <alias> <path>        any GET route (e.g. /api/map?r=6)
#   botctl.sh log <alias> [lines]       tail today's (UTC) log
#   botctl.sh wait <alias> '<regex>' [timeout_s]   wait until a NEW log line matches
#   botctl.sh restart <alias|all>       SIGTERM the bot process; manager respawns it
# The web key is read from /proc/<pid>/environ at run time and never printed.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"

pids () { pgrep -f "node .*be-friend-bot/bot.js" || true; }
alias_of () { tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | sed -n 's/^BOT_ALIAS=//p'; }
key_of () { tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | sed -n 's/^BOT_WEB_KEY=//p'; }
port_of () { ss -ltnpH 2>/dev/null | grep "pid=$1," | awk '{print $4}' | sed 's/.*://' | head -1; }
pid_for () {
  for p in $(pids); do [ "$(alias_of "$p")" = "$1" ] && { echo "$p"; return; }; done
  echo "bot '$1' is not running (see: botctl.sh list)" >&2; exit 1
}
logfile () { echo "$ROOT/bots/$1/logs/$(date -u +%F).log"; }
call () { # alias method path [json]
  local p; p=$(pid_for "$1"); local port; port=$(port_of "$p")
  [ -n "$port" ] || { echo "no web port for pid $p" >&2; exit 1; }
  if [ "$2" = POST ]; then
    curl -sS -X POST "http://127.0.0.1:$port$3" -H "x-bot-key: $(key_of "$p")" -H 'content-type: application/json' --data-binary "$4"
  else
    curl -sS "http://127.0.0.1:$port$3" -H "x-bot-key: $(key_of "$p")"
  fi
  echo
}

case "${1:-}" in
  list)
    for p in $(pids); do printf '%-10s pid=%-8s port=%s\n' "$(alias_of "$p")" "$p" "$(port_of "$p")"; done ;;
  cmd)
    [ $# -ge 3 ] || { echo "usage: botctl.sh cmd <alias> '<line>'" >&2; exit 2; }
    call "$2" POST /api/console "$(node -e 'process.stdout.write(JSON.stringify({line:process.argv[1]}))' "$3")" ;;
  status) call "$2" GET /api/status ;;
  get) call "$2" GET "$3" ;;
  log) tail -n "${3:-60}" "$(logfile "$2")" ;;
  wait)
    f=$(logfile "$2"); t=${4:-120}; start=$(wc -l < "$f" 2>/dev/null || echo 0)
    end=$((SECONDS + t))
    while [ $SECONDS -lt $end ]; do
      if tail -n +"$((start + 1))" "$f" 2>/dev/null | grep -E -m1 -- "$3"; then exit 0; fi
      sleep 2
    done
    echo "timeout after ${t}s waiting for /$3/ in $f" >&2; exit 1 ;;
  restart)
    if [ "$2" = all ]; then for p in $(pids); do kill -TERM "$p"; done; else kill -TERM "$(pid_for "$2")"; fi
    echo "sent TERM; manager.js respawns the bot(s) in a few seconds" ;;
  *) sed -n '2,9p' "$0"; exit 2 ;;
esac
