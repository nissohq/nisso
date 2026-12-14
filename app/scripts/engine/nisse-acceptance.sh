#!/bin/bash
# Engine-pack acceptance on the separate macOS test user "nisse" (Task 15 Step 3 runtime checks + Step 7 isolation).
# NEVER run it on another account: it refuses unless `id -un` is nisse and $HOME is nisse's own home.
#
# Run it in a GUI login session of nisse (Fast User Switching), so `launchctl list` sees nisse's gui domain:
#
#   bash nisse-acceptance.sh --packs ~/engine-packs --pubkey ~/engine-packs/DEV-ONLY-engine-signing.pub.pem \
#     [--electron "/Applications/Nisso.app/Contents/MacOS/Nisso"] [--memory] \
#     [--nisso] [--memory-local] [--measure] [--runs 50] [--idle 30] [--chat-config model.yaml] [--chat-env model.env]
#
# Nisso memory (R40-R47, --nisso): the core pack's bundled nisso_memory provider through the engine's own loader
# (memory_measure.py, next to this script), with --memory-local the memory-local pack too (R46). R41 and R43 need a
# real model: --chat-config is a YAML snippet with the engine's model settings (top-level keys, appended to the test
# engine's config.yaml), --chat-env an .env with its API key (copied to the test engine's home, 0600); without
# --chat-config they are SKIPPED. R45's app-side switch is a manual step (listed in the report).
#
# The measurement kit (--measure): per memory mode (off, nisso-none, nisso-local with --memory-local, hindsight with
# --memory) the download and disk size, idle and active RSS of the engine processes (summed, sampled over time),
# start time to ready, save and search latency p50/p95 over --runs calls, recall@5 on the eval's held-out queries,
# and whether pg0 runs. Extraction (auto-retain) and API embeddings need an LLM / API key and are reported SKIPPED.
# The table goes to <out>/measure.md and into report.md; the raw JSON and RSS series sit next to it.
#
# --packs holds engine-darwin-arm64-core.tar.xz (+ .sha256 .sig) and, with --memory, engine-darwin-arm64-memory.tar.xz.
# verify-pack.mjs must sit next to this script: the signature check runs it with the app's Electron as Node
# (ELECTRON_RUN_AS_NODE=1, the app's own verify code; macOS LibreSSL has no `pkeyutl -rawin`). --electron defaults to
# the installed app; a `node` on PATH is used when there is no app.
# Optional env for the Hindsight start: HS_LLM_PROVIDER, HS_LLM_MODEL, HS_LLM_API_KEY (else a dummy key: the server
# still starts and /health answers). Hindsight runs with every proxy var on a dead loopback port and HF offline (R32),
# so a real key is not reachable either; R32's retain uses chunks mode, which needs no LLM.
#
# What it does, all inside nisse's $HOME:
#   1. before-snapshot: ~/.hermes, ~/.pg0, ~/.local/state/hermes, ~/.local/bin, ~/Library/LaunchAgents,
#      ~/Library/Application Support/Nous Research and ~/.claude/.credentials.json (path, size, mtime, mode + sha256 of
#      every file; nisse's own live engine log files under ~/.hermes/**/logs are left out), and
#      `launchctl list` rows labelled ai.hermes* / com.nousresearch.hermes* (label + PID);
#   2. verifies each pack (sha256 + ed25519 signature with the given key) and extracts it like the app does
#      (runtime/<id>.tmp, then rename) under "~/Library/Application Support/Engine Acceptance/engine" (a space in it);
#   3. runs the runtime checks of docs/superpowers/plans/2026-12-10-engine-pack-audit.md with the app's child env
#      (src/main/engine/env.ts: engine HERMES_HOME, HERMES_GATEWAY_LOCK_DIR, CLAUDE_CONFIG_DIR, the serve token, real
#      HOME; the profile lifecycle with the engine home shim) and the app's config (auth.adopt_external_logins: false),
#      sampling
#      `lsof` of every process it started for paths in the protected dirs;
#   4. stops only the process groups it started, takes the after-snapshot and diffs;
#   5. writes ~/engine-acceptance-<timestamp>/report.md (+ raw files).
#
# It never uses sudo, never runs launchctl except the read-only `launchctl list`, never writes outside
# ~/engine-acceptance-* and "~/Library/Application Support/Engine Acceptance", and never signals a process it did
# not start. Read it before running it.
set -uo pipefail

# ---------- guards: nisse only, own home only ----------
[ "$(id -u)" -ne 0 ] || { echo "refusing to run as root" >&2; exit 2; }
[ "$(id -un)" = "nisse" ] || { echo "refusing: only the macOS user 'nisse' may run this (you are $(id -un))" >&2; exit 2; }
ME_HOME="$(dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
{ [ -n "$ME_HOME" ] && [ "$HOME" = "$ME_HOME" ]; } || { echo "refusing: HOME ($HOME) is not nisse's home ($ME_HOME)" >&2; exit 2; }
# Resolve the kit dir BEFORE the cd (a relative $0 would otherwise resolve against $HOME).
KIT="$(cd "$(dirname "$0")" && pwd)" || exit 2
START_DIR="$PWD"
cd "$HOME" || exit 2

abspath() { case "$1" in /*) printf '%s' "$1" ;; "~"|"~/"*) printf '%s' "$HOME${1#\~}" ;; *) printf '%s/%s' "$START_DIR" "$1" ;; esac; }
PACKS=""; PUBKEY=""; MEMORY=false; ELECTRON="/Applications/Nisso.app/Contents/MacOS/Nisso"
NISSO=false; MEMLOCAL=false; MEASURE=false; RUNS=50; IDLE=30; CHATCFG=""; CHATENV=""
while [ $# -gt 0 ]; do
  case "$1" in
    --packs) PACKS="$(abspath "$2")"; shift 2 ;;
    --pubkey) PUBKEY="$(abspath "$2")"; shift 2 ;;
    --electron) ELECTRON="$(abspath "$2")"; shift 2 ;;
    --memory) MEMORY=true; shift ;;
    --nisso) NISSO=true; shift ;;
    --memory-local) MEMLOCAL=true; shift ;;
    --measure) MEASURE=true; NISSO=true; shift ;;
    --runs) RUNS="$2"; shift 2 ;;
    --idle) IDLE="$2"; shift 2 ;;
    --chat-config) CHATCFG="$(abspath "$2")"; shift 2 ;;
    --chat-env) CHATENV="$(abspath "$2")"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
{ [ -f "$PACKS/engine-darwin-arm64-core.tar.xz" ] && [ -f "$PUBKEY" ]; } || { echo "usage: $0 --packs <dir> --pubkey <pem> [--memory]" >&2; exit 2; }
PACKS="$(cd "$PACKS" && pwd)"
case "$PACKS/" in "$HOME"/*) ;; *) echo "refusing: --packs must be inside $HOME" >&2; exit 2 ;; esac
[ -f "$KIT/verify-pack.mjs" ] || { echo "verify-pack.mjs must sit next to this script" >&2; exit 2; }
case "$RUNS$IDLE" in *[!0-9]*) echo "--runs and --idle take whole numbers" >&2; exit 2 ;; esac
if $NISSO; then [ -f "$KIT/memory_measure.py" ] || { echo "memory_measure.py must sit next to this script" >&2; exit 2; }; fi
# The packs ship without the plugin's eval set (lean core): the kit carries its own copy for the held-out recall.
if $MEASURE; then [ -f "$KIT/nisso_memory_eval/run.py" ] && [ -f "$KIT/nisso_memory_eval/queries.jsonl" ] || {
  echo "nisso_memory_eval/ must sit next to this script (a copy of app/engine/plugins/nisso_memory/eval)" >&2; exit 2; }; fi
if $MEMLOCAL; then [ -f "$PACKS/engine-darwin-arm64-memory-local.tar.xz" ] || { echo "--memory-local needs engine-darwin-arm64-memory-local.tar.xz in --packs" >&2; exit 2; }; fi
[ -z "$CHATCFG" ] || [ -f "$CHATCFG" ] || { echo "--chat-config: no such file" >&2; exit 2; }
[ -z "$CHATENV" ] || [ -f "$CHATENV" ] || { echo "--chat-env: no such file" >&2; exit 2; }
if [ -x "$ELECTRON" ]; then VERIFY=(env -i ELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$KIT/verify-pack.mjs")
elif command -v node >/dev/null 2>&1; then VERIFY=(node "$KIT/verify-pack.mjs")
else echo "no verifier: install the app (or pass --electron <its MacOS binary>), or put node on PATH" >&2; exit 2; fi

# ---------- every path this script writes (all under $HOME) ----------
TS="$(date +%Y%m%d-%H%M%S)"
OUT="$HOME/engine-acceptance-$TS"
ENG="$HOME/Library/Application Support/Engine Acceptance/engine"
EHOME="$ENG/home"; ELOCK="$ENG/gateway-locks"; EBIN="$ENG/bin"; EBACK="$ENG/backups"
EHS_HOME="$ENG/hindsight/home"; EHS_PG0="$ENG/hindsight/pg0"
ESHIM="$ENG/home-shim"; ECLAUDE="$ENG/claude-config"; R1HOME="$ENG/r1-scratch-home"; EMANAGED="$ENG/managed"
rm -rf "$ENG"
mkdir -p "$OUT" "$EHOME" "$ELOCK" "$EBIN" "$EBACK" "$EHS_HOME" "$EHS_PG0" "$ENG/runtime" "$ENG/logs" "$ESHIM" "$ECLAUDE" "$R1HOME" "$EMANAGED"
# The app's config before any engine child runs (builtin-config.ts disableExternalLogins, fix wave I1).
printf 'auth:\n  adopt_external_logins: false\n' > "$EHOME/config.yaml"
printf 'auth:\n  adopt_external_logins: false\n' > "$EMANAGED/config.yaml"   # writeManagedPolicy (HERMES_MANAGED_DIR)
chmod 700 "$ELOCK"
REPORT="$OUT/report.md"; LOG="$OUT/checks.log"; : > "$LOG"
PASS=0; FAIL=0; SKIP=0
say() { printf '%s\n' "$*" >> "$REPORT"; printf '%s\n' "$*"; }
ok() { say "- [x] **$1** $2"; PASS=$((PASS+1)); }
bad() { say "- [ ] **$1** $2 **FAIL**${3:+ ($3)}"; FAIL=$((FAIL+1)); }
skip() { say "- [-] **$1** $2 (skipped: $3)"; SKIP=$((SKIP+1)); }
check() { local id="$1" desc="$2"; shift 2; echo "== $id: $*" >> "$LOG"; if "$@" >> "$LOG" 2>&1; then ok "$id" "$desc"; else bad "$id" "$desc" "see checks.log"; fi; }
now_ms() { /usr/bin/perl -MTime::HiRes=time -e 'printf "%d", time()*1000'; }
# rss_sum <pid...>: summed RSS (KiB) of those processes and their process groups, each process counted once.
rss_sum() {
  local p; { for p in "$@"; do [ -n "$p" ] || continue; pgrep -g "$p" 2>/dev/null; echo "$p"; done; } | grep -E '^[0-9]+$' | sort -u \
    | while read -r q; do ps -o rss= -p "$q" 2>/dev/null; done | awk '{s+=$1} END {print s+0}'
}
# rss_track <file> <seconds> <tag> <pid...>: one "<epoch ms> <tag> <KiB>" line a second.
rss_track() { local f="$1" n="$2" tag="$3"; shift 3; local i; for i in $(seq 1 "$n"); do echo "$(now_ms) $tag $(rss_sum "$@")" >> "$f"; sleep 1; done; }

say "# Engine-pack acceptance: $(id -un)@$(hostname -s), $(date)"
say ""
say "macOS $(sw_vers -productVersion) $(uname -m). Packs: \`$PACKS\`. Signature key: \`$PUBKEY\`."
say ""

# ---------- 1. snapshots ----------
PROTECTED=(.hermes .pg0 .local/state/hermes .local/bin Library/LaunchAgents "Library/Application Support/Nous Research" .claude/.credentials.json)
# nisse's own running engine keeps appending to its logs: those (and their dirs' mtimes) are not evidence either way.
LIVE_LOGS=(-path '.hermes/logs' -o -path '.hermes/logs/*' -o -path '.hermes/profiles/*/logs' -o -path '.hermes/profiles/*/logs/*')
snapshot() { # snapshot <before|after>
  local t="$1"
  (cd "$HOME" && for d in "${PROTECTED[@]}"; do [ -e "$d" ] && find "$d" \( "${LIVE_LOGS[@]}" \) -prune -o -print0; done 2>/dev/null \
    | sort -z | xargs -0 stat -f '%N %z %m %p' 2>/dev/null) > "$OUT/$t-files.txt"
  (cd "$HOME" && for d in "${PROTECTED[@]}"; do [ -e "$d" ] && find "$d" \( "${LIVE_LOGS[@]}" \) -prune -o -type f -print0; done 2>/dev/null \
    | sort -z | xargs -0 shasum -a 256 2>/dev/null) > "$OUT/$t-sha.txt"
  launchctl list 2>/dev/null | awk '$3 ~ /^(ai\.hermes|com\.nousresearch\.hermes)/ {print $3, $1}' | sort > "$OUT/$t-launchctl.txt"
}
# --- snapshot filter (begin) ---
# nisse's own running gateway rewrites exactly these files on its heartbeat and cron tick (the no-engine control run
# changes the same 8 entries): they are not evidence either way. Their dirs' mtimes move with each atomic rewrite, so
# a directory line is compared without its mtime (a file added or removed still shows as its own line).
GATEWAY_OWNED_RE='^\.hermes/(profiles/[^/]+/)?(gateway_state\.json|state/gateway\.heartbeat|cron/\.tick\.lock|cron/ticker_heartbeat|cron/ticker_last_success)$'
snap_filter_files() { # stdin: "path size mtime mode" lines -> the same, gateway-owned files dropped, dir mtimes blanked
  awk -v re="$GATEWAY_OWNED_RE" '{
    n = NF; mode = $n; path = $0; sub(/ [^ ]+ [^ ]+ [^ ]+$/, "", path)
    if (path ~ re) next
    if (mode ~ /^40/) { $(n-1) = "-" }
    print
  }'
}
snap_filter_sha() { # stdin: "sha  path" lines -> gateway-owned files dropped
  awk -v re="$GATEWAY_OWNED_RE" '{ path = $0; sub(/^[0-9a-f]+  /, "", path); if (path ~ re) next; print }'
}
# --- snapshot filter (end) ---
snapshot before
touch "$OUT/.mark"
say "## Before"
say ""
say "- launchd jobs ai.hermes*/com.nousresearch.hermes*: $(wc -l < "$OUT/before-launchctl.txt" | tr -d ' ')"
say "- files in the protected dirs: $(wc -l < "$OUT/before-sha.txt" | tr -d ' ')"
[ -d "$HOME/.hermes" ] || say "- WARNING: nisse has no ~/.hermes: the 'existing engine's half is not exercised."
grep -q '^ai\.hermes' "$OUT/before-launchctl.txt" || say "- WARNING: no ai.hermes.* job is running for nisse."
say ""

# ---------- process bookkeeping: only our own groups ----------
PIDS=()
# bg <logname> <cmd...>: start in its own process group (job control), remembered for lsof and stop.
bg() { local name="$1"; shift; set -m; "$@" > "$ENG/logs/$name.log" 2>&1 & local p=$!; set +m; PIDS+=("$p"); LASTPID=$p; }
sample_lsof() {
  for p in "${PIDS[@]:-}"; do
    [ -n "$p" ] || continue
    for q in $(pgrep -g "$p" 2>/dev/null) "$p"; do
      lsof -p "$q" -Fn 2>/dev/null | sed -n 's/^n//p'
    done
  done | while IFS= read -r f; do
    for d in "${PROTECTED[@]}"; do case "$f" in "$HOME/$d"|"$HOME/$d"/*) echo "$f";; esac; done
  done >> "$OUT/lsof-hits.txt"
}
stop_all() {
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill -TERM "-$p" 2>/dev/null; done
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    local alive=0; for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill -0 "-$p" 2>/dev/null && alive=1; done
    [ "$alive" = 0 ] && break; sleep 1
  done
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill -KILL "-$p" 2>/dev/null; done
  PIDS=()
  # pg0 daemonises postgres out of Hindsight's group: like the app (src/main/engine/pg0.ts stopEnginePostgres), stop it
  # explicitly by the pid in OUR data dir's postmaster.pid, only if that process runs on OUR data dir.
  stop_engine_pg
  # Survivors after that are what the app would leave behind (R27); then end any on OUR engine pg0 dir (only those).
  pgrep -fl "$EHS_PG0" >> "$OUT/orphans.txt" 2>/dev/null
  pgrep -f "$EHS_PG0" 2>/dev/null | while read -r p; do kill -TERM "$p" 2>/dev/null; done
}
# stop_engine_pg: SIGINT (postgres fast shutdown, what `pg_ctl stop -m fast` sends) to the postmaster named by the engine
# data dir's postmaster.pid when its command line holds that data dir; wait up to 15 s for postmaster.pid to go; SIGKILL
# as a last resort only if the file still names that same live engine postmaster.
stop_engine_pg() {
  local dd="$EHS_PG0/instances/hindsight/data" pid cmd i
  [ -f "$dd/postmaster.pid" ] || return 0
  pid="$(head -1 "$dd/postmaster.pid" | tr -d ' ')"
  case "$pid" in ''|*[!0-9]*) return 0 ;; esac
  cmd="$(ps -o command= -p "$pid" 2>/dev/null)"
  case "$cmd" in *"$dd"*) ;; *) echo "postmaster.pid names $pid, not an engine postgres: left alone" >> "$OUT/pg-stop.txt"; return 0 ;; esac
  echo "SIGINT $pid ($cmd)" >> "$OUT/pg-stop.txt"; kill -INT "$pid" 2>/dev/null
  for i in $(seq 1 150); do { [ -f "$dd/postmaster.pid" ] && kill -0 "$pid" 2>/dev/null; } || break; sleep 0.1; done
  if [ -f "$dd/postmaster.pid" ] && kill -0 "$pid" 2>/dev/null && [ "$(head -1 "$dd/postmaster.pid" | tr -d ' ')" = "$pid" ]; then
    case "$(ps -o command= -p "$pid" 2>/dev/null)" in *"$dd"*) echo "SIGKILL $pid (still up after 15 s)" >> "$OUT/pg-stop.txt"; kill -KILL "$pid" 2>/dev/null ;; esac
  else echo "stopped $pid" >> "$OUT/pg-stop.txt"; fi
}
trap stop_all EXIT
: > "$OUT/lsof-hits.txt"; : > "$OUT/orphans.txt"; : > "$OUT/pg-stop.txt"

# ---------- 2. verify + extract ----------
install_pack() { # install_pack <kind>; sets PACKDIR
  local kind="$1" a="$PACKS/engine-darwin-arm64-$1.tar.xz"
  local sha; sha="$(shasum -a 256 "$a" | awk '{print $1}')"
  [ "$sha" = "$(tr -d ' \n' < "$a.sha256")" ] || { echo "sha256 mismatch ($kind)"; return 1; }
  # The app's verifyPackSignature (verify-pack.mjs). Pass only on its explicit `VERIFIED <sha256>` line for THIS sha:
  # an exit 0 without it (a skipped check) is a failure.
  local v; v="$("${VERIFY[@]}" "$a" "$PUBKEY" 2>&1)"; echo "$v"
  printf '%s\n' "$v" | grep -qx "VERIFIED $sha" || { echo "no VERIFIED line for $kind"; return 1; }
  local tmp="$ENG/runtime/$kind.tmp"; rm -rf "$tmp"; mkdir -p "$tmp"
  env -i PATH=/usr/bin:/bin COPYFILE_DISABLE=1 /usr/bin/tar -xf "$a" -C "$tmp" || return 1   # no zstd/xz binary needed
  local id; id="$(/usr/bin/plutil -extract id raw -o - "$tmp/pack.json")" || return 1
  [ -z "$(find "$tmp" -type l -lname '/*' | head -1)" ] || { echo "absolute symlink in $kind"; return 1; }
  mv "$tmp" "$ENG/runtime/$id" && PACKDIR="$ENG/runtime/$id"
}
say "## Runtime checks"
say ""
if install_pack core >> "$LOG" 2>&1; then CORE="$PACKDIR"; ok P1 "core pack: sha256 + signature verified, extracted with an empty env to \`$CORE\`"
else bad P1 "core pack verify/extract"; exit 1; fi
ENGINE_BIN="$CORE/$(/usr/bin/plutil -extract hermes.entry raw -o - "$CORE/pack.json")"
HVER="$(/usr/bin/plutil -extract hermes.version raw -o - "$CORE/pack.json")"

# The env the app gives an engine child (env.ts childEnv('engine') + builtin.ts serve token). PATH: a node shim that
# fails loudly (no Electron here), then the system dirs.
printf '#!/bin/sh\necho "engine node shim called: $*" >&2\nexit 127\n' > "$EBIN/node"; chmod 755 "$EBIN/node"
TOKEN="$(openssl rand -hex 32)"
# henv: an engine child (real HOME). henv_shim: a profile lifecycle child (HOME = the engine home shim, C1).
henv() { env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-en_US.UTF-8}" \
  PATH="$EBIN:/usr/bin:/bin:/usr/sbin:/sbin" HERMES_HOME="$EHOME" HERMES_GATEWAY_LOCK_DIR="$ELOCK" CLAUDE_CONFIG_DIR="$ECLAUDE" HERMES_MANAGED_DIR="$EMANAGED" "$@"; }
henv_shim() { env -i HOME="$ESHIM" USER="$USER" LOGNAME="$LOGNAME" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-en_US.UTF-8}" \
  PATH="$EBIN:/usr/bin:/bin:/usr/sbin:/sbin" HERMES_HOME="$EHOME" HERMES_GATEWAY_LOCK_DIR="$ELOCK" CLAUDE_CONFIG_DIR="$ECLAUDE" HERMES_MANAGED_DIR="$EMANAGED" "$@"; }
# listen_local <pid...>: those processes listen on TCP, and only on loopback. Nothing to look at is a FAIL.
listen_local() {
  local pids; pids="$(printf '%s\n' "$@" | grep -E '^[0-9]+$' | sort -u | tr '\n' ',' | sed 's/,$//')"
  [ -n "$pids" ] || { echo "no process found to check"; return 1; }
  local l; l="$(lsof -nP -a -p "$pids" -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $9}')"
  echo "$l"
  [ -n "$l" ] || { echo "no listening socket"; return 1; }
  ! printf '%s\n' "$l" | grep -vE '^(127\.0\.0\.1|\[::1\]):' | grep -q .
}
# localbin_unchanged: ~/.local/bin exactly as in the before-snapshot.
localbin_unchanged() {
  diff <(grep '^\.local/bin' "$OUT/before-files.txt") \
    <(cd "$HOME" && [ -e .local/bin ] && find .local/bin -print0 | sort -z | xargs -0 stat -f '%N %z %m %p' 2>/dev/null)
}

# R1-R3: the launcher and --version (the app's self-test).
check R1 "launcher refuses to run without HERMES_HOME (scratch HOME)" sh -c "! env -i PATH=/usr/bin:/bin HOME='$R1HOME' '$ENGINE_BIN' --version"
check R2 "\`hermes --version\` exits 0 and names $HVER" bash -c "$(declare -f henv); EHOME='$EHOME' ELOCK='$ELOCK' EBIN='$EBIN' ECLAUDE='$ECLAUDE' EMANAGED='$EMANAGED' henv '$ENGINE_BIN' --version | tee '$OUT/version.txt' | grep -q '$HVER'"
check R3 "\`--version\` shows no 'out of sync' / update offer" sh -c "! grep -qiE 'out of sync|update available|run .hermes update' '$OUT/version.txt'"

# R4-R11: serve (audit items 4, 6, 7). The app's argv.
SPORT=47811
T_SERVE0="$(now_ms)"
bg serve env -i HOME="$HOME" USER="$USER" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-en_US.UTF-8}" PATH="$EBIN:/usr/bin:/bin:/usr/sbin:/sbin" \
  HERMES_HOME="$EHOME" HERMES_GATEWAY_LOCK_DIR="$ELOCK" CLAUDE_CONFIG_DIR="$ECLAUDE" HERMES_MANAGED_DIR="$EMANAGED" HERMES_DASHBOARD_SESSION_TOKEN="$TOKEN" \
  "$ENGINE_BIN" serve --host 127.0.0.1 --port "$SPORT" --skip-build
SERVE=$LASTPID
up=false; for _ in $(seq 1 90); do curl -fs "http://127.0.0.1:$SPORT/api/health" >/dev/null 2>&1 && { up=true; break; }; sleep 1; done
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
if $up; then
  SERVE_READY_MS=$(( $(now_ms) - T_SERVE0 ))
  ok R4 "serve answers /api/health on 127.0.0.1:$SPORT (no token needed)"
  sample_lsof
  check R5 "an API path without the token is 401" test "$(code "http://127.0.0.1:$SPORT/api/sessions")" = 401
  # R6a: before the gateway has started once, the pinned engine's session store does not exist yet, so a valid token
  # gets the documented 503 (hermes_cli/web_routers/sessions.py). The app shows "the engine is starting" for it.
  r6a_not_initialized() {
    local st
    st="$(curl -s -o "$OUT/r6a-body.txt" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$SPORT/api/sessions")"
    echo "R6a status: $st; body: $(head -c 2000 "$OUT/r6a-body.txt" 2>/dev/null)"
    [ "$st" = 503 ] && grep -qi 'not initialized' "$OUT/r6a-body.txt"
  }
  check R6a "Bearer <token> before the gateway: the documented 503 \"Session store is not initialized\"" r6a_not_initialized
  check R7 "a foreign Host header is refused (400)" test "$(code -H 'Host: evil.example' -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$SPORT/api/sessions")" = 400
  check R8 "a foreign Origin without the token is 401" test "$(code -H 'Origin: http://evil.example' "http://127.0.0.1:$SPORT/api/sessions")" = 401
  curl -s -i -N --max-time 5 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Origin: http://evil.example' \
    "http://127.0.0.1:$SPORT/api/ws?token=$TOKEN" > "$OUT/ws-foreign-origin.txt" 2>&1
  check R9 "a WebSocket with a foreign Origin is refused (403, or 101 then close 4403)" bash -c "head -1 '$OUT/ws-foreign-origin.txt' | grep -q ' 403' || grep -qa \$'\\x11\\x33' '$OUT/ws-foreign-origin.txt'"
  # FAIL when the group has no process or nothing listens (an empty pgrep proves nothing).
  check R10 "serve listens, on 127.0.0.1 only" listen_local $(pgrep -g "$SERVE" 2>/dev/null) "$SERVE"
  check R11 "the host-serve record lives in the engine lock dir" sh -c "ls '$ELOCK' | grep -q host-serve"
  check R12 "the engine token is not in nisse's own lock dir" sh -c "! grep -rqs '$TOKEN' '$HOME/.local/state/hermes'"
else
  bad R4 "serve did not come up in 90 s" "see logs/serve.log"
fi

# R13-R16: gateway (audit item 4). Only after serve, like the app.
if $up; then
  bg gateway env -i HOME="$HOME" USER="$USER" TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-en_US.UTF-8}" PATH="$EBIN:/usr/bin:/bin:/usr/sbin:/sbin" \
    HERMES_HOME="$EHOME" HERMES_GATEWAY_LOCK_DIR="$ELOCK" CLAUDE_CONFIG_DIR="$ECLAUDE" HERMES_MANAGED_DIR="$EMANAGED" "$ENGINE_BIN" gateway run --external-supervisor
  GW=$LASTPID
  for _ in 1 2 3 4 5 6; do sleep 10; sample_lsof; echo "$(now_ms) idle $(rss_sum "$SERVE" "$GW")" >> "$OUT/rss-off.txt"; done
  check R13 "gateway still running after 60 s" kill -0 "$GW"
  # R6b: with the gateway up, the session store exists: Bearer <token> must get 200 (polled up to 20 s).
  r6b_poll() {
    local st="" i
    for i in $(seq 1 20); do
      st="$(curl -s -o "$OUT/r6b-body.txt" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$SPORT/api/sessions")"
      [ "$st" = 200 ] && return 0
      sleep 1
    done
    echo "R6b never got 200 in 20 s; last status: $st; last body: $(head -c 2000 "$OUT/r6b-body.txt" 2>/dev/null)"
    return 1
  }
  if kill -0 "$GW" 2>/dev/null; then
    check R6b "Bearer <token> after the gateway started: 200 (polled up to 20 s)" r6b_poll
  else
    skip R6b "Bearer <token> after the gateway started: 200" "the gateway is not running (R13)"
  fi
  launchctl list 2>/dev/null | awk '$3 ~ /^(ai\.hermes|com\.nousresearch\.hermes)/ {print $3, $1}' | sort > "$OUT/during-launchctl.txt"
  check R14 "launchd jobs (labels + PIDs) unchanged while serve + gateway run" cmp -s "$OUT/before-launchctl.txt" "$OUT/during-launchctl.txt"
  check R15 "no com.nousresearch.hermes.runtime.* job created" sh -c "! grep -q '^com\.nousresearch\.hermes\.runtime' '$OUT/during-launchctl.txt' || grep -q '^com\.nousresearch\.hermes\.runtime' '$OUT/before-launchctl.txt'"
  check R16 "host-gateway record only in the engine lock dir" sh -c "! grep -qs '$EHOME' '$HOME/.local/state/hermes/gateway-locks/host-gateway.json'"
else skip R13-R16 "gateway" "serve did not start"; fi
stop_all

# R17-R19: backup (audit item 8), the app's upgrade.ts argv.
check R17 "\`hermes backup --output <engine>/backups/t1.zip\` writes exactly that file" bash -c "$(declare -f henv); EHOME='$EHOME' ELOCK='$ELOCK' EBIN='$EBIN' ECLAUDE='$ECLAUDE' EMANAGED='$EMANAGED' henv '$ENGINE_BIN' backup --output '$EBACK/t1.zip' && test -s '$EBACK/t1.zip'"
check R18 "no hermes-backup-*.zip appeared in nisse's home" sh -c "! ls '$HOME'/hermes-backup-*.zip 2>/dev/null | grep -q ."
unzip -l "$EBACK/t1.zip" > "$OUT/backup-listing.txt" 2>&1
if grep -q '_external/' "$OUT/backup-listing.txt"; then say "- [!] **R19** the backup copied real-HOME memory-provider files (\`_external/\`): see backup-listing.txt (not a write, but decide)"; else ok R19 "backup holds no real-HOME (_external) files"; fi

# R28-R31: the app's profile lifecycle (fix wave C1): create then delete through the CLI with the home shim. A name
# nisse's own engine does not use; ~/.local/bin is compared right after.
PNAME="ehsaccept$(date +%s)"
check R28 "\`hermes profile create $PNAME --no-alias\` (home shim) makes the engine profile" \
  bash -c "$(declare -f henv_shim); ESHIM='$ESHIM' EHOME='$EHOME' ELOCK='$ELOCK' EBIN='$EBIN' ECLAUDE='$ECLAUDE' EMANAGED='$EMANAGED' henv_shim '$ENGINE_BIN' profile create '$PNAME' --no-alias && test -d '$EHOME/profiles/$PNAME'"
check R29 "~/.local/bin unchanged after the create" localbin_unchanged
check R30 "\`hermes profile delete $PNAME --yes\` (home shim) removes it" \
  bash -c "$(declare -f henv_shim); ESHIM='$ESHIM' EHOME='$EHOME' ELOCK='$ELOCK' EBIN='$EBIN' ECLAUDE='$ECLAUDE' EMANAGED='$EMANAGED' henv_shim '$ENGINE_BIN' profile delete '$PNAME' --yes && test ! -e '$EHOME/profiles/$PNAME'"
check R31 "~/.local/bin unchanged after the delete, and no wrapper outside the shim" localbin_unchanged
find "$ESHIM" -print > "$OUT/home-shim-after-profiles.txt" 2>/dev/null

# R20: no ~/.local/bin exposure (audit F2), after everything above.
check R20 "~/.local/bin/hermes* unchanged" localbin_unchanged

# R40-R47: Nisso memory (the core pack's bundled nisso_memory), through the engine's own provider loader.
NM_REL="$(/usr/bin/plutil -extract plugins.nissoMemory raw -o - "$CORE/pack.json" 2>/dev/null)"
local_dir_of() { # local_dir_of <memory-local pack dir>: <pack>/<dirname of local.site>, refusing an absolute or .. path
  local site; site="$(/usr/bin/plutil -extract local.site raw -o - "$1/pack.json" 2>/dev/null)" || return 1
  case "$site" in ''|/*|*..*) return 1;; esac
  [ -d "$1/$(dirname "$site")/site" ] || return 1
  echo "$1/$(dirname "$site")"
}
PYH_REL="$(/usr/bin/plutil -extract hermes.python raw -o - "$CORE/pack.json" 2>/dev/null)"
PYH="$CORE/${PYH_REL:-$(dirname "$(dirname "$(/usr/bin/plutil -extract hermes.entry raw -o - "$CORE/pack.json")")")/venv/bin/python3}"
HAGENT="$CORE/${NM_REL%/plugins/memory/nisso_memory}"
LOCALDIR=""
# pyrun <home> <args...>: the pack's Python with the engine tree on PYTHONPATH, an empty env, every proxy dead and
# HOME = the given engine-side dir (never nisse's): the helper only ever writes under its --home.
pyrun() { local h="$1"; shift; mkdir -p "$h"; env -i HOME="$h" PATH=/usr/bin:/bin TMPDIR="${TMPDIR:-/tmp}" LANG="${LANG:-en_US.UTF-8}" \
  PYTHONPATH="$HAGENT" PYTHONNOUSERSITE=1 HERMES_HOME="$h" HF_HUB_OFFLINE=1 \
  HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 \
  http_proxy=http://127.0.0.1:9 all_proxy=http://127.0.0.1:9 NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost "$PYH" -s "$@"; }
if $NISSO; then
  say ""
  say "## Nisso memory"
  say ""
  r40() {
    [ -n "$NM_REL" ] || { echo "pack.json declares no plugins.nissoMemory"; return 1; }
    [ -f "$CORE/$NM_REL/__init__.py" ] && [ -f "$CORE/$NM_REL/__main__.py" ] || { echo "no provider dir at $NM_REL"; return 1; }
    env -i PATH=/usr/bin:/bin "$PYH" -I -c 'import sqlite3; c = sqlite3.connect(":memory:"); c.execute("CREATE VIRTUAL TABLE t USING fts5(x)"); print("fts5 ok", sqlite3.sqlite_version)'
  }
  check R40 "the core pack bundles nisso_memory (pack.json plugins.nissoMemory) and the pack's Python has SQLite FTS5" r40
  check R42 "memory_save, then an accentless Hungarian memory_search finds it (provider via the engine's loader)" \
    pyrun "$ENG/nisso-r42" "$KIT/memory_measure.py" r42 --home "$ENG/nisso-r42"
  check R44 "auto-recall (prefetch) on 5 nonsense prompts injects nothing" pyrun "$ENG/nisso-r44" "$KIT/memory_measure.py" r44 --home "$ENG/nisso-r44"
  if [ -n "$CHATCFG" ]; then
    # R41/R43: real turns through `hermes chat -q` with memory.provider nisso_memory and the given model settings.
    { cat "$CHATCFG"; printf '\nmemory:\n  provider: nisso_memory\n'; } >> "$EHOME/config.yaml"
    # The model's API key, if any, goes into the TEST engine's own .env (owner-only), never nisse's ~/.hermes.
    [ -z "$CHATENV" ] || { cp "$CHATENV" "$EHOME/.env" && chmod 600 "$EHOME/.env"; }
    touch "$OUT/.chat-mark"; sleep 1
    chat() { henv "$ENGINE_BIN" chat -q "$1" >> "$OUT/chat.txt" 2>&1; }
    r41() {
      chat "Hi! My name is Nisse, I work in a bakery in Rivertown." && chat "Remember: we order the flour from the Baker mill every Tuesday." \
        && chat "Thanks, that is all for today." || return 1
      test -s "$EHOME/nisso_memory/memory.db" || { echo "no $EHOME/nisso_memory/memory.db"; return 1; }
      # Nothing new anywhere in nisse's home outside the kit's own two places.
      local new; new="$(cd "$HOME" && /usr/bin/find . -newer "$OUT/.chat-mark" \( -path './engine-acceptance-*' -o -path './Library/Application Support/Engine Acceptance' -o -path './Library/Caches' -o -path './Library/Logs' -o -path './.hermes' -o -path './Library/Saved Application State' \) -prune -o -type f -print 2>/dev/null | head -20)"
      [ -z "$new" ] || { echo "new files under ~: $new"; return 1; }
    }
    check R41 "a 3-turn \`hermes chat -q\` session with memory.provider nisso_memory creates <ENG>/home/nisso_memory/memory.db and nothing under ~" r41
    r43() {
      local i; for i in 1 2 3; do chat "One more thing ($i): we clean the oven every Friday." || return 1; done
      sleep 20   # extraction runs on a background thread after the 6th turn
      local auto; auto="$(pyrun "$ENG/nisso-cli" "$CORE/$NM_REL/__main__.py" stats --home "$EHOME" | env -i "$PYH" -I -c 'import json, sys; print(json.load(sys.stdin).get("by_source", {}).get("auto", 0))' 2>/dev/null || echo 0)"
      pyrun "$ENG/nisso-cli" "$CORE/$NM_REL/__main__.py" list --home "$EHOME" --limit 20 > "$OUT/r43-rows.json"
      echo "auto rows: $auto"; [ "${auto:-0}" -ge 1 ] && [ "${auto:-0}" -le 5 ]
    }
    check R43 "auto-retain after 6 turns saved 1-5 rows (review them by hand in r43-rows.json for precision)" r43
    if grep -rqs '<memory-context' "$EHOME/logs" 2>/dev/null; then say "- [i] request logs mention <memory-context: compare with R44 by hand"; fi
  else
    skip R41 "3-turn chat session creates the memory DB" "no model configured (--chat-config not given)"
    skip R43 "auto-retain after 6 turns" "extraction needs an LLM (--chat-config not given)"
  fi
  if $MEMLOCAL; then
    # NISSO_MEMORY_LOCAL_DIR is the dir holding site/ and model/: the parent of pack.json's local.site, as the app
    # computes it (pack-manifest.ts memoryLocalDir), not the pack root.
    if install_pack memory-local >> "$LOG" 2>&1 && LOCALDIR="$(local_dir_of "$PACKDIR")"; then ok R46a "memory-local pack verified and extracted to \`$LOCALDIR\`"
      check R46 "the local embedder loads from the memory-local pack and a backfill reaches pending 0" \
        pyrun "$ENG/nisso-r46" "$KIT/memory_measure.py" r46 --home "$ENG/nisso-r46" --local-dir "$LOCALDIR"
    else bad R46a "memory-local pack verify/extract"; fi
  else skip R46 "memory-local install and local backfill" "--memory-local not given"; fi
  say "- [ ] **R45 (manual, in the app)** Settings > Engine > Memory: switch to Hindsight (the memory pack downloads, pg0 starts: \`pgrep -fl pg0\`), then back to Nisso memory (pg0 stops; the Hindsight data dir under the app's engine/hindsight/pg0 is still there). The kit checks the stop-keeps-data half as R45b with --memory."
fi

# The measurement kit, Nisso modes (the provider in a helper process; its RSS overhead is what the gateway would carry).
if $MEASURE; then
  measure_nisso() { # measure_nisso <none|local>
    local emb="$1" h="$ENG/measure-nisso-$1" extra=()
    [ "$emb" = local ] && extra=(--local-dir "$LOCALDIR")
    pyrun "$h" "$KIT/memory_measure.py" nisso --home "$h" --embedder "$emb" --runs "$RUNS" --idle "$IDLE" ${extra[@]+"${extra[@]}"} \
      > "$OUT/measure-nisso-$emb.json" 2>> "$LOG"
  }
  if measure_nisso none; then ok M1 "measured nisso-none (measure-nisso-none.json)"; else bad M1 "measure nisso-none" "see checks.log"; fi
  if [ -n "$LOCALDIR" ]; then
    if measure_nisso local; then ok M2 "measured nisso-local (measure-nisso-local.json)"; else bad M2 "measure nisso-local" "see checks.log"; fi
  else skip M2 "measure nisso-local" "--memory-local not given"; fi
fi

# R21-R27, R32: Hindsight (audit items 11, 12) with the app's env (childEnv('hindsight'), incl. the bundled-model env) and cwd.
if $MEMORY; then
  if install_pack memory >> "$LOG" 2>&1; then MEM="$PACKDIR"; ok R21 "memory pack verified and extracted to \`$MEM\`"
    HPORT=47812
    : > "$EHS_HOME/.env"   # the app's .env stop file
    printf 'HINDSIGHT_API_LLM_PROVIDER=%s\nHINDSIGHT_API_LLM_MODEL=%s\nHINDSIGHT_API_LLM_API_KEY=%s\n' \
      "${HS_LLM_PROVIDER:-openai}" "${HS_LLM_MODEL:-gpt-4o-mini}" "${HS_LLM_API_KEY:-sk-dummy}" > "$ENG/hindsight/hindsight.env"
    chmod 600 "$ENG/hindsight/hindsight.env"
    PY="$MEM/$(/usr/bin/plutil -extract hindsight.python raw -o - "$MEM/pack.json")"
    CMD_JSON="$(/usr/bin/plutil -extract hindsight.cmd json -o - "$MEM/pack.json")"
    ARGS=()
    # The verified pack's own Python fills the placeholders (no /usr/bin/python3: it may be a CLT stub).
    while IFS= read -r a; do ARGS+=("$a"); done < <(env -i HOME="$EHS_HOME" "$PY" -I -c 'import json,sys
for a in json.loads(sys.argv[1]): print(a.replace("{python}",sys.argv[2]).replace("{port}",sys.argv[3]))' "$CMD_JSON" "$PY" "$HPORT")
    printf '%s\n' "${ARGS[@]}" | grep -qx -- '--host' || ARGS+=(--host 127.0.0.1)
    HSENV=(); while IFS= read -r l; do [ -n "$l" ] && HSENV+=("$l"); done < "$ENG/hindsight/hindsight.env"
    # The model env the app sets (env.ts childEnv('hindsight') + hindsightModelDirs): HF_HOME under the engine Hindsight
    # home; a pack that ships its models (pack.json hindsight.models) gets the in-pack caches and the offline flags.
    MODELENV=(HF_HOME="$EHS_HOME/.cache/huggingface")
    HS_HUB="$(/usr/bin/plutil -extract hindsight.models.hfHubCache raw -o - "$MEM/pack.json" 2>/dev/null)"
    HS_FR="$(/usr/bin/plutil -extract hindsight.models.flashrankCache raw -o - "$MEM/pack.json" 2>/dev/null)"
    HS_TK="$(/usr/bin/plutil -extract hindsight.models.tiktokenCache raw -o - "$MEM/pack.json" 2>/dev/null)"
    if [ -n "$HS_HUB" ] && [ -n "$HS_FR" ] && [ -n "$HS_TK" ]; then
      MODELENV+=(HF_HUB_CACHE="$MEM/$HS_HUB" HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR="$MEM/$HS_FR" TIKTOKEN_CACHE_DIR="$MEM/$HS_TK" \
        HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1)
    else
      MODELENV+=(HINDSIGHT_API_RERANKER_FLASHRANK_CACHE_DIR="$EHS_HOME/.cache/flashrank" TIKTOKEN_CACHE_DIR="$EHS_HOME/.cache/tiktoken")
    fi
    # R32: outbound access impossible for THIS process only: every proxy var points at a closed loopback port (discard,
    # 9), so any download attempt (huggingface_hub, flashrank's requests, tiktoken, the LLM client) fails fast; loopback
    # (the kit's own curl, pg0) is exempt. chunks extraction (hindsight_api config.py RETAIN_EXTRACTION_MODES) lets the
    # R32 retain store text without an LLM, so the dummy key is enough; recall still embeds, reranks and counts tokens.
    NONET=(HTTPS_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 http_proxy=http://127.0.0.1:9 \
      ALL_PROXY=http://127.0.0.1:9 all_proxy=http://127.0.0.1:9 NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
      HINDSIGHT_API_RETAIN_EXTRACTION_MODE=chunks)
    # Caches outside the engine where an HF/FlashRank/tiktoken download would land (defaults of each library).
    TMPD="${TMPDIR:-/tmp}"
    OUTSIDE=("$HOME/.cache/huggingface" "$HOME/.cache/torch" "$HOME/.cache/flashrank" "$HOME/Library/Caches/huggingface" \
      "$TMPD/data-gym-cache" "/tmp/data-gym-cache" "$TMPD/ms-marco-MiniLM-L-12-v2" "/tmp/ms-marco-MiniLM-L-12-v2" "/tmp/ms-marco-MiniLM-L-12-v2.zip")
    models_listing() { [ -n "$HS_HUB" ] && (cd "$MEM/hindsight" && /usr/bin/find models -print0 | sort -z | xargs -0 /usr/bin/stat -f '%N %z %m %p'); }
    models_listing > "$OUT/models-before.txt" 2>/dev/null
    # The app picks pg0's port itself (src/main/engine/pg0.ts pickDbPort): a free 127.0.0.1 port nothing answers on
    # (127.0.0.1 or ::1), never pg0's auto-pick; persisted in the engine (here: $ENG/pg-port) and given to Hindsight as
    # HINDSIGHT_API_DATABASE_URL=pg0://hindsight:<port> (hindsight_api/pg0.py parse_pg0_url -> pg0 start --port).
    PGPORT="$(env -i HOME="$EHS_HOME" "$PY" -I -c 'import socket
for _ in range(20):
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close()
    used = False
    for host, fam in (("127.0.0.1", socket.AF_INET), ("::1", socket.AF_INET6)):
        c = socket.socket(fam); c.settimeout(0.5)
        try:
            c.connect((host, p)); used = True
        except OSError:
            pass
        finally:
            c.close()
    if not used and p not in (5432, 8888, 9119, 9999):
        print(p); break')"
    echo "$PGPORT" > "$ENG/pg-port"
    touch "$OUT/.hs-mark"; sleep 1
    T_HS0="$(now_ms)"
    bg hindsight sh -c 'cd "$1" && shift && exec "$@"' _ "$EHS_HOME" env -i HOME="$EHS_HOME" PATH=/usr/bin:/bin TMPDIR="$TMPD" \
      PG0_HOME="$EHS_PG0" HINDSIGHT_ENABLE_CP=false "${HSENV[@]}" "${MODELENV[@]}" "${NONET[@]}" \
      HINDSIGHT_API_DATABASE_URL="pg0://hindsight:$PGPORT" "${ARGS[@]}"
    HSP=$LASTPID
    hup=false; for _ in $(seq 1 240); do curl -fs "http://127.0.0.1:$HPORT/health" >/dev/null 2>&1 && { hup=true; break; }; kill -0 "$HSP" 2>/dev/null || break; sleep 1; done
    HS_READY_MS=$(( $(now_ms) - T_HS0 ))
    sample_lsof
    if $hup; then ok R22 "Hindsight /health answers on 127.0.0.1:$HPORT"; else bad R22 "Hindsight /health" "see logs/hindsight.log"; fi
    # Its group plus any postgres on OUR pg0 dir that daemonised out of the group; nothing found is a FAIL.
    check R23 "Hindsight and its postgres listen, on loopback only" listen_local $(pgrep -g "$HSP" 2>/dev/null) $(pgrep -f "$EHS_PG0" 2>/dev/null) "$HSP"
    check R24 "pg0 data landed in the engine (PG0_HOME), not ~/.pg0" sh -c "test -n \"\$(ls -A '$EHS_PG0')\""
    check R25 "Hindsight's writable state landed under the engine Hindsight home" sh -c "ls -A '$EHS_HOME' | grep -q ."
    check R26 "postgres runs from the pack's pg0 on the engine data dir (not PATH or ~/.local/bin)" sh -c "ps -axo command | grep -v grep | grep postgres | grep -q '$ENG'"
    # R32: the first start downloads nothing (models in the pack, network blocked for Hindsight, see NONET above).
    if $hup; then
      ok R32a "Hindsight /health came up with HF offline and every proxy dead (no download possible)"
      r32_retain() {
        local st
        st="$(curl -s -o "$OUT/r32-retain.txt" -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
          -d '{"items":[{"content":"Nisse keeps the spare key under the blue flowerpot by the back door."},{"content":"The weekly team meeting is on Tuesday at 10 in room B."},{"content":"The office plants are watered on Fridays."}]}' \
          "http://127.0.0.1:$HPORT/v1/default/banks/r32-accept/memories")"
        echo "retain: $st $(head -c 1500 "$OUT/r32-retain.txt")"; [ "${st#2}" != "$st" ]
      }
      r32_recall() {
        local st
        st="$(curl -s -o "$OUT/r32-recall.txt" -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
          -d '{"query":"Where is the spare key?"}' "http://127.0.0.1:$HPORT/v1/default/banks/r32-accept/memories/recall")"
        echo "recall: $st $(head -c 3000 "$OUT/r32-recall.txt")"; [ "$st" = 200 ] && grep -q 'flowerpot' "$OUT/r32-recall.txt"
      }
      check R32b "offline retain (chunks mode, no LLM) answers 2xx: embeddings + tiktoken from the pack" r32_retain
      check R32c "offline recall finds the retained fact: embeddings, FlashRank reranker and tiktoken from the pack" r32_recall
    else
      bad R32a "Hindsight /health with HF offline and the network blocked" "see logs/hindsight.log"
    fi
    r32_outside() {
      local d hit=0
      for d in "${OUTSIDE[@]}"; do
        [ -e "$d" ] || continue
        if [ -n "$(/usr/bin/find "$d" -newer "$OUT/.hs-mark" -print 2>/dev/null | head -5)" ]; then echo "new files in $d:"; /usr/bin/find "$d" -newer "$OUT/.hs-mark" -print | head -20; hit=1; fi
      done
      # Nor any downloaded model inside the engine's own writable caches.
      if /usr/bin/find "$EHS_HOME" \( -name '*.onnx' -o -name '*.safetensors' -o -name '*.tiktoken' -o -name 'models--*' \) -print | grep .; then hit=1; fi
      [ "$hit" = 0 ]
    }
    check R32d "no file appeared in any HF/FlashRank/tiktoken cache outside the engine, and no model was downloaded into it" r32_outside
    if [ -n "$HS_HUB" ]; then
      check R32e "the pack's bundled models dir is unchanged (read, never written)" bash -c "cd '$MEM/hindsight' && /usr/bin/find models -print0 | sort -z | xargs -0 /usr/bin/stat -f '%N %z %m %p' | cmp -s - '$OUT/models-before.txt'"
    else
      bad R32e "the memory pack ships no models (pack.json hindsight.models missing)"
    fi
    # R33: the engine postgres listens only on the engine-picked port, on loopback (127.0.0.1, plus [::1] on the same
    # port if postgres' default listen_addresses=localhost binds it), and Hindsight's DB connections go to that port.
    r33() {
      local pgp hsp l c
      [ -n "$PGPORT" ] || { echo "no engine postgres port was picked"; return 1; }
      pgp="$(pgrep -f "$EHS_PG0" 2>/dev/null | sort -u | tr '\n' ',' | sed 's/,$//')"
      [ -n "$pgp" ] || { echo "no engine postgres running"; return 1; }
      l="$(lsof -nP -a -p "$pgp" -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print $9}' | sort -u)"
      echo "postgres listens: $l"
      printf '%s\n' "$l" | grep -qx "127.0.0.1:$PGPORT" || { echo "not listening on 127.0.0.1:$PGPORT"; return 1; }
      ! printf '%s\n' "$l" | grep -vxE "127\.0\.0\.1:$PGPORT|\[::1\]:$PGPORT" | grep -q . || { echo "listens elsewhere too"; return 1; }
      hsp="$( { pgrep -g "$HSP" 2>/dev/null; echo "$HSP"; } | sort -u | tr '\n' ',' | sed 's/,$//')"
      c="$(lsof -nP -a -p "$hsp" -iTCP -sTCP:ESTABLISHED 2>/dev/null | awk 'NR>1{print $9}' | grep -- '->' | sort -u)"
      echo "Hindsight connections: $c"
      printf '%s\n' "$c" | grep -qE -- "->(127\.0\.0\.1|\[::1\]):$PGPORT\$" || { echo "no Hindsight connection to the engine postgres port"; return 1; }
      ! printf '%s\n' "$c" | grep -E -- '->' | grep -vE -- "->(127\.0\.0\.1|\[::1\]):$PGPORT\$" | grep -E -- ':(5432|5433|5434)$' | grep -q . || { echo "Hindsight talks to another postgres port"; return 1; }
    }
    check R33 "engine postgres listens only on the engine-picked port $PGPORT (loopback) and Hindsight's DB connection targets it" r33
    if $MEASURE && $hup; then
      # Idle, then active (the helper's retain/recall load) RSS of Hindsight's group and the engine postgres.
      HS_PIDS=("$HSP" $(pgrep -f "$EHS_PG0" 2>/dev/null))
      rss_track "$OUT/rss-hindsight.txt" "$IDLE" idle "${HS_PIDS[@]}"
      ( while [ ! -e "$OUT/.hs-measure-done" ]; do echo "$(now_ms) active $(rss_sum "$HSP" $(pgrep -f "$EHS_PG0" 2>/dev/null))" >> "$OUT/rss-hindsight.txt"; sleep 1; done ) &
      HS_SAMPLER=$!
      pyrun "$ENG/measure-hindsight" "$KIT/memory_measure.py" hindsight --url "http://127.0.0.1:$HPORT" --runs "$RUNS" \
        > "$OUT/measure-hindsight.json" 2>> "$LOG" && ok M3 "measured hindsight (measure-hindsight.json)" || bad M3 "measure hindsight" "see checks.log"
      touch "$OUT/.hs-measure-done"; wait "$HS_SAMPLER" 2>/dev/null
      pgrep -f "$EHS_PG0" >/dev/null 2>&1 && echo yes > "$OUT/pg0-running-hindsight.txt" || echo no > "$OUT/pg0-running-hindsight.txt"
      du -sk "$EHS_PG0" | awk '{print $1}' > "$OUT/hindsight-data-kb.txt"
    fi
    ps -axo pid,pgid,command | grep -v grep | grep -E 'postgres|pg0' > "$OUT/postgres-procs.txt" || true
    stop_all; sleep 3
    check R27 "no postgres on the engine data dir survived the stop (group stop + the explicit engine postgres stop, as the app does)" sh -c "! test -s '$OUT/orphans.txt'"
    $NISSO && check R45b "after Hindsight stops (a switch back to Nisso memory), its pg0 data dir is still there" sh -c "test -n \"\$(ls -A '$EHS_PG0' 2>/dev/null)\" && ! pgrep -f '$EHS_PG0'"
  else bad R21 "memory pack verify/extract"; fi
else skip R21-R32 "Hindsight" "--memory not given"; fi

# ---------- 4. after ----------
stop_all
sleep 2
snapshot after
say ""
say "## Isolation diff"
say ""
if cmp -s "$OUT/before-launchctl.txt" "$OUT/after-launchctl.txt"; then ok I1 "launchd jobs ai.hermes*/com.nousresearch.hermes* (labels and PIDs) identical"
else bad I1 "launchd jobs changed"; { echo '```'; diff "$OUT/before-launchctl.txt" "$OUT/after-launchctl.txt"; echo '```'; } >> "$REPORT"; fi
for t in before after; do
  snap_filter_files < "$OUT/$t-files.txt" > "$OUT/$t-files.cmp.txt"
  snap_filter_sha < "$OUT/$t-sha.txt" > "$OUT/$t-sha.cmp.txt"
done
SNAP_SAME=false
cmp -s "$OUT/before-files.cmp.txt" "$OUT/after-files.cmp.txt" && cmp -s "$OUT/before-sha.cmp.txt" "$OUT/after-sha.cmp.txt" && SNAP_SAME=true
if $SNAP_SAME; then
  ok I2 "protected dirs identical (paths, sizes, mtimes, modes, sha256), nisse's own gateway heartbeat/cron/state files aside"
  if ! cmp -s "$OUT/before-files.txt" "$OUT/after-files.txt"; then
    say "  - [i] only nisse's own gateway touched its files (not counted): $(diff "$OUT/before-files.txt" "$OUT/after-files.txt" | grep -c '^>' | tr -d ' ') entries"
  fi
else
  bad I2 "protected dirs changed beyond nisse's own gateway files (see below)"
  { echo '```'; diff "$OUT/before-files.cmp.txt" "$OUT/after-files.cmp.txt" | head -60; diff "$OUT/before-sha.cmp.txt" "$OUT/after-sha.cmp.txt" | head -20; echo '```'; } >> "$REPORT"
fi
if $NISSO; then
  if $SNAP_SAME; then ok R47 "~ snapshot before and after identical with Nisso memory exercised (= I2)"
  else bad R47 "~ snapshot changed (see I2)"; fi
fi
if [ -s "$OUT/lsof-hits.txt" ]; then bad I3 "an engine process had a protected path open"; { echo '```'; sort -u "$OUT/lsof-hits.txt" | head -40; echo '```'; } >> "$REPORT"
else ok I3 "no engine process had a path in the protected dirs open (lsof samples)"; fi
say ""
say "I1 (same PIDs) and I3 (no open handles) are the direct evidence. nisse's own live engine log files are left out of"
say "I2; if I2 still fails, compare the changed paths with what nisse's running engine writes (state.db, sessions);"
say "rerun with nisse's engine idle to separate the two."
if $MEASURE; then
  # Download (pack archives) and disk (extracted runtime dirs, KiB) per mode, then the comparison table.
  kb() { du -sk "$1" 2>/dev/null | awk '{print $1}'; }
  bytes() { stat -f %z "$1" 2>/dev/null || echo 0; }
  {
    echo "core_dl=$(bytes "$PACKS/engine-darwin-arm64-core.tar.xz")"; echo "core_disk_kb=$(kb "$CORE")"
    [ -n "${MEM:-}" ] && { echo "memory_dl=$(bytes "$PACKS/engine-darwin-arm64-memory.tar.xz")"; echo "memory_disk_kb=$(kb "$MEM")"; }
    [ -n "$LOCALDIR" ] && { echo "local_dl=$(bytes "$PACKS/engine-darwin-arm64-memory-local.tar.xz")"; echo "local_disk_kb=$(kb "$LOCALDIR")"; }
    echo "serve_ready_ms=${SERVE_READY_MS:-}"; echo "hs_ready_ms=${HS_READY_MS:-}"; echo "runs=$RUNS"; echo "idle=$IDLE"
    echo "llm_key=$([ -n "$CHATCFG" ] && echo yes || echo no)"
  } > "$OUT/measure-env.txt"
  env -i PATH=/usr/bin:/bin "$PYH" -I "$KIT/memory_measure_report.py" "$OUT" > "$OUT/measure.md" 2>> "$LOG" \
    && { say ""; cat "$OUT/measure.md" >> "$REPORT"; cat "$OUT/measure.md"; } || bad M9 "measurement report" "see checks.log"
fi
say ""
say "**Result: $PASS passed, $FAIL failed, $SKIP skipped.** Raw files: \`$OUT\`. Engine logs: \`$ENG/logs\`."
say ""
say "The test engine stays in \"$ENG\" for inspection; delete that folder when done."
[ "$FAIL" -eq 0 ]
