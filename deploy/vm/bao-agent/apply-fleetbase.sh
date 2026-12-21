#!/usr/bin/env bash
# apply-fleetbase.sh   (no arguments; run by the Fleetbase VM Bao Agent as root after every template
#                       render, and by bootstrap.sh when it changes expected.env)
#
# The agent stages five files in /etc/fleetbase/rendered/ (root only): four env files and the
# registry login. All five are rendered from one KV v2 secret and each starts with
# KV_VERSION=<that secret's version>. The templates render independently, so this script, once all
# five exist:
#   1. copies them into a private snapshot: everything below reads that copy, never the live files;
#   2. promotes only one generation: unless all five carry the same KV_VERSION it exits 0 and waits
#      for the next render (the hook of the file that is still old or new runs again);
#   3. refuses a file that holds anything but the keys its own template defines, once each (no
#      duplicate, no key that differs only in case, no extra or missing key, no blank, comment or
#      carriage-return line): a KV value with a newline can inject neither a key nor a line;
#   4. checks the snapshot against /etc/fleetbase/expected.env (tunnel ID and hosts), so a secret
#      cloned from another environment is refused before it reaches the stack;
#   5. writes the files that changed to /etc/fleetbase/{env,registry}/ with the owner and mode the
#      rootless containers need, and repairs owner and mode of the ones that did not change. An env
#      file starts with FLEETBASE_KV_VERSION=<n>; registry/kv_version, written last, holds <n>, which
#      is how fleetbase-deploy tells a complete generation from a half-promoted one;
#   6. try-restarts the units of every changed env file (skipping units that are not installed yet),
#      never starts or enables anything.
# A refused render leaves the last good files in place and restarts nothing. Messages name keys,
# never values. Every render calls this script, so everything is serialized with flock.
#
# Timing: a hook that changes api.env try-restarts application, queue and scheduler one after the
# other (up to 300 s start plus 90 s stop each, 1170 s in all). The other hooks wait for the lock up
# to LOCK_WAIT_SECONDS (900 s, less than that worst case: a hook that gives up fails and the agent
# restarts). A later run does not apply what is left: the files are promoted before the restarts, so it
# finds them equal and restarts nothing, and a unit can stay on the old value until it is restarted by
# hand (the runbook's Troubleshooting covers it). agent.hcl lets every hook run 20 minutes (1200 s).
#
# Test overrides: FLEETBASE_CONFIG_DIR, FLEETBASE_TEMPLATE_DIR, FLEETBASE_USER, FLEETBASE_APPLY_LOCK.
set -euo pipefail
umask 077

CONFIG_DIR="${FLEETBASE_CONFIG_DIR:-/etc/fleetbase}"
# The templates the agent renders: the keys each may define are read from them, once, there.
TEMPLATE_DIR="${FLEETBASE_TEMPLATE_DIR:-/etc/bao-agent/fleetbase}"
RUN_USER="${FLEETBASE_USER:-fleetbase}"
# In the agent's own RuntimeDirectory (root only), not in the world-writable /run/lock.
LOCK_FILE="${FLEETBASE_APPLY_LOCK:-/run/bao-agent-fleetbase/apply.lock}"
LOCK_WAIT_SECONDS=900

ENV_FILES="api.env mysql.env socket.env cloudflared.env"
STAGED_FILES="api.env mysql.env socket.env cloudflared.env registry-auth.json"

RENDERED="$CONFIG_DIR/rendered"
# Where the checks and the promotion read from: the private snapshot once it is taken.
WORK="$RENDERED"
SNAPSHOT=""
CHANGED=""
FAILED_KEYS=""
# The one KV version of the snapshot, set by check_generation.
KV_N=""

fail() {
  echo "apply-fleetbase: $*" >&2
  exit 1
}

cleanup() {
  if [ -n "$SNAPSHOT" ]; then
    rm -rf "$SNAPSHOT"
  fi
}
trap cleanup EXIT

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

# Value of KEY in a KEY=value file (first match, CR stripped), empty when absent.
env_value() {
  { grep -m1 "^$2=" "$1" 2>/dev/null || true; } | cut -d= -f2- | tr -d '\r'
}

# Lower-cased host of a value that is exactly https://host[:port] followed by /... or nothing.
# Empty (so refused) for any other scheme, userinfo, ? or # right after the host, or backslash.
url_host() {
  local re='^https://([A-Za-z0-9.-]+)(:[0-9]+)?(/.*)?$'
  if [[ "$1" =~ $re ]]; then
    lower "${BASH_REMATCH[1]}"
  fi
}

# Tunnel ID (`t`) of a cloudflared TUNNEL_TOKEN: base64 of a flat JSON object with exactly the keys
# a, t and s, each once and each a string, in any order. Empty for anything else (a nested object, a
# duplicate key, an extra key, a non-string value), so cloudflared and this guard read the same `t`.
tunnel_id_of() {
  local token pad json keys at
  local pair='"([ats])":"([^]["\\{}[:cntrl:]]*)"'
  local re="^\\{$pair,$pair,$pair\\}\$"
  token="$(printf '%s' "$1" | tr -d '[:space:]' | tr '_-' '/+')"
  pad=$(( (4 - ${#token} % 4) % 4 ))
  while [ "$pad" -gt 0 ]; do
    token="$token="
    pad=$((pad - 1))
  done
  json="$({ printf '%s' "$token" | base64 -d 2>/dev/null || true; })"
  [[ "$json" =~ $re ]] || return 0
  keys="$(printf '%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[5]}" | sort | tr -d '\n')"
  [ "$keys" = ast ] || return 0
  for at in 1 3 5; do
    if [ "${BASH_REMATCH[$at]}" = t ]; then
      printf '%s' "${BASH_REMATCH[$((at + 1))]}"
    fi
  done
}

refuse() {
  FAILED_KEYS="$FAILED_KEYS $1"
  echo "apply-fleetbase: refused: $1 in $2 does not match $3 of expected.env" >&2
}

# check_host <KEY> <staged file> <EXPECTED_KEY> <expected host> <function that extracts the host>
check_host() {
  local actual
  actual="$("$5" "$(env_value "$WORK/$2" "$1")")"
  if [ -z "$actual" ] || [ "$actual" != "$4" ]; then
    refuse "$1" "$2" "$3"
  fi
}

# ---------------------------------------------------------------- one generation

# All five staged files exist, or exit quietly: the next template's render calls this script again.
all_rendered() {
  local name
  for name in $STAGED_FILES; do
    if [ ! -s "$RENDERED/$name" ]; then
      echo "apply-fleetbase: $name not rendered yet, waiting for the next template"
      return 1
    fi
  done
}

# Copy the staged files once into a private directory: what is checked is what is promoted.
take_snapshot() {
  local name
  SNAPSHOT="$(mktemp -d "$RENDERED/snapshot.XXXXXX")"
  for name in $STAGED_FILES; do
    cp "$RENDERED/$name" "$SNAPSHOT/$name"
  done
  WORK="$SNAPSHOT"
}

# Every file starts with KV_VERSION=<n>. Mixed versions are a render in progress, not an error: exit 0
# and let the next render's hook decide. A file without a stamp cannot be told apart: refused.
check_generation() {
  local name first seen versions="" count=0
  for name in $STAGED_FILES; do
    first="$(head -n 1 "$WORK/$name")"
    [[ "$first" =~ ^KV_VERSION=[0-9]+$ ]] ||
      fail "refused: $name has no KV_VERSION stamp on its first line: nothing promoted, nothing restarted"
    seen="${first#KV_VERSION=}"
    case " $versions " in
      *" $seen "*) ;;
      *) versions="${versions:+$versions }$seen"; count=$((count + 1)) ;;
    esac
  done
  if [ "$count" != 1 ]; then
    echo "apply-fleetbase: the staged files come from different KV versions ($versions): waiting for the next render"
    exit 0
  fi
  KV_N="$versions"
}

# ---------------------------------------------------------------- what a file may hold

# The KEY names a template defines (its own lines, KV_VERSION excluded), one per line.
allowed_keys() {
  local template="$TEMPLATE_DIR/$1.ctmpl"
  [ -r "$template" ] || fail "refused: template $template is not readable: nothing promoted, nothing restarted"
  { grep -o '^[A-Za-z_][A-Za-z0-9_]*=' "$template" || true; } | tr -d '=' | { grep -vx KV_VERSION || true; }
}

# check_file <staged file>: after the stamp, only KEY=value lines, each key the template's own, once
# (compared without case), all of them present. A value with a newline can only produce a line that
# breaks one of these rules.
check_file() {
  local name="$1" canon line key seen=" " first=1
  canon=" $(allowed_keys "$name" | tr '\n' ' ') "
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      *$'\r'*) fail "refused: $name has a carriage return (a value with a newline?): nothing promoted, nothing restarted" ;;
    esac
    if [ "$first" = 1 ]; then
      first=0
      continue
    fi
    [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]] ||
      fail "refused: $name has a line that is not KEY=value (a value with a newline?): nothing promoted, nothing restarted"
    key="${BASH_REMATCH[1]}"
    case "$seen" in
      *" $(lower "$key") "*) fail "refused: $name has a duplicate $key (keys are compared without case): nothing promoted, nothing restarted" ;;
    esac
    seen="$seen$(lower "$key") "
    case "$canon" in
      *" $key "*) ;;
      *) fail "refused: $name has the key $key, which its template does not define: nothing promoted, nothing restarted" ;;
    esac
  done < "$WORK/$name"
  for key in $canon; do
    case "$seen" in
      *" $(lower "$key") "*) ;;
      *) fail "refused: $name is missing $key: nothing promoted, nothing restarted" ;;
    esac
  done
}

check_files() {
  local name
  for name in $STAGED_FILES; do
    check_file "$name"
  done
}

# The origins the socket server accepts: the console host over https and wss, on any port.
expected_socket_options() {
  printf '{"origins":"https://%s:*,wss://%s:*"}' "$1" "$1"
}

check_socket_options() {
  local actual
  actual="$(env_value "$WORK/socket.env" SOCKETCLUSTER_OPTIONS)"
  if [ "$actual" != "$(expected_socket_options "$1")" ]; then
    refuse SOCKETCLUSTER_OPTIONS socket.env EXPECTED_CONSOLE_HOST
  fi
}

guard() {
  local expected="$CONFIG_DIR/expected.env" key tunnel console_host api_host
  for key in EXPECTED_TUNNEL_ID EXPECTED_CONSOLE_HOST EXPECTED_API_HOST; do
    [ -n "$(env_value "$expected" "$key")" ] || fail "refused: $key is missing from $expected"
  done
  console_host="$(lower "$(env_value "$expected" EXPECTED_CONSOLE_HOST)")"
  api_host="$(lower "$(env_value "$expected" EXPECTED_API_HOST)")"

  tunnel="$(tunnel_id_of "$(env_value "$WORK/cloudflared.env" TUNNEL_TOKEN)")"
  if [ -z "$tunnel" ] || [ "$tunnel" != "$(env_value "$expected" EXPECTED_TUNNEL_ID)" ]; then
    refuse TUNNEL_TOKEN cloudflared.env EXPECTED_TUNNEL_ID
  fi
  check_host APP_URL api.env EXPECTED_API_HOST "$api_host" url_host
  check_host CONSOLE_HOST api.env EXPECTED_CONSOLE_HOST "$console_host" url_host
  check_host SOCKETCLUSTER_ORIGIN api.env EXPECTED_CONSOLE_HOST "$console_host" url_host
  check_host SESSION_DOMAIN api.env EXPECTED_API_HOST "$api_host" lower
  check_socket_options "$console_host"
  [ -z "$FAILED_KEYS" ] || fail "nothing promoted, nothing restarted"
}

# ---------------------------------------------------------------- bodies

# The snapshot files become what is promoted: env files with FLEETBASE_KV_VERSION=<n> as their first
# line, the registry login as its JSON line, and the version file registry/kv_version.
make_bodies() {
  local name value
  for name in $ENV_FILES; do
    {
      printf 'FLEETBASE_KV_VERSION=%s\n' "$KV_N"
      tail -n +2 "$WORK/$name"
    } > "$WORK/$name.body"
    mv -f "$WORK/$name.body" "$WORK/$name"
  done
  value="$(env_value "$WORK/registry-auth.json" AUTH_JSON)"
  [ -n "$value" ] || fail "refused: registry-auth.json has an empty AUTH_JSON: nothing promoted, nothing restarted"
  printf '%s\n' "$value" > "$WORK/registry-auth.json"
  printf '%s\n' "$KV_N" > "$WORK/kv_version"
}

# ---------------------------------------------------------------- promotion

# promote <snapshot name> <destination file> <owner> <group> <mode>: copy a changed file into place;
# a file with the same content still gets its owner and mode set again.
promote() {
  local name="$1" dest="$2" owner="$3" group="$4" mode="$5" tmp
  if [ -f "$dest" ] && cmp -s "$WORK/$name" "$dest"; then
    chmod "$mode" "$dest"
    chown "$owner:$group" "$dest"
    return 0
  fi
  tmp="$dest.new.$$"
  cp "$WORK/$name" "$tmp"
  chmod "$mode" "$tmp"
  chown "$owner:$group" "$tmp"
  mv -f "$tmp" "$dest"
  CHANGED="$CHANGED $name"
}

# The env files first, the pull credential next, and kv_version last: a deploy that reads a
# kv_version equal to the stamp of every env file knows the generation is complete.
promote_all() {
  local name
  for name in $ENV_FILES; do
    promote "$name" "$CONFIG_DIR/env/$name" root "$RUN_USER" 0640
  done
  # The stack user reads it through --authfile.
  promote registry-auth.json "$CONFIG_DIR/registry/auth.json" root "$RUN_USER" 0640
  promote kv_version "$CONFIG_DIR/registry/kv_version" root "$RUN_USER" 0640
}

# ---------------------------------------------------------------- restarts

# The units that read an env file. mysql.env restarts nothing: MySQL keeps the passwords it was
# initialised with, and rotating them is a manual step (deploy/vm/README.md).
units_of() {
  case "$1" in
    api.env) echo "application.service queue.service scheduler.service" ;;
    socket.env) echo "socket.service" ;;
    cloudflared.env) echo "cloudflared.service" ;;
  esac
}

# not-found for a unit Quadlet cannot generate yet (application, queue, scheduler, console and
# socket before the first deploy).
unit_is_missing() {
  local state
  state="$(systemctl --user -M "$RUN_USER@.host" show -p LoadState --value "$1" 2>/dev/null || true)"
  [ "$state" = not-found ]
}

# try-restart: a stopped unit stays stopped (cloudflared without the tunnel marker is never started).
restart_unit() {
  if unit_is_missing "$1"; then
    echo "apply-fleetbase: $1 not installed yet, skipped (the first deploy creates it)"
    return 0
  fi
  if ! systemctl --user -M "$RUN_USER@.host" try-restart "$1"; then
    echo "apply-fleetbase: try-restart $1 failed: restart it by hand" >&2
    return 1
  fi
}

restart_changed() {
  local name unit status=0
  for name in $CHANGED; do
    for unit in $(units_of "$name"); do
      restart_unit "$unit" || status=1
    done
  done
  return "$status"
}

main() {
  mkdir -p "$(dirname "$LOCK_FILE")"
  exec 9>"$LOCK_FILE"
  flock -w "$LOCK_WAIT_SECONDS" 9 || fail "could not take the apply lock within $LOCK_WAIT_SECONDS s"
  # Left by a run that was killed; the lock makes sure none is in use.
  rm -rf "$RENDERED"/snapshot.*
  all_rendered || exit 0
  take_snapshot
  check_generation
  check_files
  guard
  make_bodies
  promote_all
  restart_changed
}

main
