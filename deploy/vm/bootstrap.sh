#!/usr/bin/env bash
# bootstrap.sh uat --jenkins-ip <ipv4 of the CI host> --authorized-key <file> --tunnel-id <uuid>
#              --console-host <host> --api-host <host> --socket-host <host>
#              --mysql-image <ref@sha256:...> --redis-image <ref@sha256:...>
#              --mailpit-image <ref@sha256:...> --cloudflared-image <ref@sha256:...>
#              --registry <host:port> [--dry-run]
#
# Run as root, on the VM, from a `git archive` of the reviewed commit, with BAO_ADDR set to the OpenBao
# URL. The flag checks are in bootstrap-validators.sh, next to this file. --registry names the registry
# the Fleetbase images come from: it goes into the auth template and into /etc/fleetbase/image-registry,
# which fleetbase-deploy reads. Installs the stack user `fleetbase` (locked password, own subordinate ids, linger), /etc/fleetbase,
# the sshd Match block, the Quadlet units with the image drop-ins of the four third-party units,
# fleetbase-deploy, and the VM Bao Agent files; enables and starts nothing. Last it checks that
# rootless Podman works as fleetbase. role_id and secret_id are never touched (the operator writes
# them, deploy/vm/README.md) and the tunnel marker is never created. Safe to re-run.
#
# It shares the VM with micro-erp and refuses (exit 2, before it writes anything, also on a dry run)
# when that would collide: a Fleetbase loopback port in use by another user, an overlapping subordinate
# id range, a path it would write that resolves into micro-erp's files or belongs to user microerp,
# micro-erp's registries drop-in or the OpenBao CA missing (they are micro-erp's, only required here),
# the deploy key already authorized for micro-erp. It always prints the capacity it sees and refuses
# below 6 GiB MemAvailable / 40 GiB free on the first install only.
#
# --dry-run (any user) prints the authorized_keys line and the planned actions, and writes nothing.
# A non-root dry run that cannot read /etc/bao-agent says the CA could not be checked and goes on.
# INSTALL_ROOT (default empty) prefixes every path it writes; the tests use it. As root it is refused
# unless FLEETBASE_TEST_MODE=1: a stray INSTALL_ROOT in a root shell would send every write elsewhere.
# FLEETBASE_QUADLET_GENERATOR ("skip" disables the unit check), FLEETBASE_MEMINFO, FLEETBASE_SS and
# FLEETBASE_DF replace the generator, /proc/meminfo, ss and df (for the tests).
#
# Writes below /var/lib/fleetbase refuse symlinked path components: the stack user owns parts of it.
# When the agent has staged renders it runs apply-fleetbase.sh once more, so a changed expected.env
# applies now (exit 1, all else installed, when that refuses). That apply try-restarts the units of any
# env file it promotes; bootstrap restarts nothing else. The agent reads agent.hcl and its templates
# only at start: restart an enabled bao-agent-fleetbase after a run that changed them.
set -euo pipefail
umask 077

ROOT="${INSTALL_ROOT:-}"
SRC="$(cd "$(dirname "$0")" && pwd)"
QUADLET_SRC="$SRC/../quadlet"
ENV_SRC="$SRC/../env"
INITDB_SRC="$SRC/../mysql/initdb.d"
AGENT_SRC="$SRC/bao-agent"
GENERATOR="${FLEETBASE_QUADLET_GENERATOR:-/usr/lib/systemd/user-generators/podman-user-generator}"
MEMINFO="${FLEETBASE_MEMINFO:-/proc/meminfo}"
SS="${FLEETBASE_SS:-ss}"
DF="${FLEETBASE_DF:-df}"

STACK_USER=fleetbase
STACK_HOME=/var/lib/fleetbase
# Rootless Quadlet reads /etc/containers/systemd/users/<uid> (Podman >= 4.4); the rootful generator
# skips users/. UNIT_DIR is set by resolve_unit_dir once the user, and so its uid, exists.
UNIT_ROOT=/etc/containers/systemd/users
UNIT_DIR=""
STACK_UID=""
CONFIG=/etc/fleetbase
REGISTRY_FILE="$CONFIG/image-registry"
AGENT_DIR=/etc/bao-agent
AGENT_CONF="$AGENT_DIR/fleetbase"
CA_PATH="$AGENT_DIR/openbao-ca.pem"
REGISTRIES_DROPIN=/etc/containers/registries.conf.d/50-micro-erp.conf
DEPLOY_BIN=/usr/local/bin/fleetbase-deploy
LIB_DIR=/usr/local/lib/fleetbase
AGENT_UNIT=bao-agent-fleetbase
AGENT_UNIT_PATH=/etc/systemd/system/$AGENT_UNIT.service
SSHD_DROPIN=/etc/ssh/sshd_config.d/50-fleetbase.conf
LOOPBACK_PORTS="18000 18001 18002 18025"
MIN_MEM_KB=6291456
MIN_FREE_KIB=41943040
# What micro-erp owns on this host: nothing below may be written into it (E.2).
MICROERP_USER=microerp
MICROERP_PATHS="/etc/micro-erp /var/lib/micro-erp /etc/bao-agent/vm /usr/local/lib/micro-erp /etc/ssh/sshd_config.d/50-micro-erp.conf /usr/local/bin/micro-erp-deploy /etc/systemd/system/bao-agent-vm.service"
MICROERP_KEYS=/etc/micro-erp/ssh/authorized_keys
# Units that exist before the first deploy: the five deployed ones have no Image= until
# fleetbase-deploy writes their drop-in, so the generator cannot be asked about them.
VALIDATED_UNITS="fleetbase.network mysql-data.volume api-extensions.volume storage-app.volume mysql.container redis.container mailpit.container cloudflared.container"
# The units whose image comes from a bootstrap flag, and the ones fleetbase-deploy writes.
THIRD_PARTY_UNITS="mysql redis mailpit cloudflared"
DEPLOYED_UNITS="application queue scheduler console socket"

DRY=0
ENV_NAME=""
JENKINS_IP=""
KEY_FILE=""
TUNNEL_ID=""
CONSOLE_HOST=""
API_HOST=""
SOCKET_HOST=""
MYSQL_IMAGE=""
REDIS_IMAGE=""
MAILPIT_IMAGE=""
CLOUDFLARED_IMAGE=""
REGISTRY=""
STAGE=""
KEY_LINE=""
KEY_B64=""
USER_EXISTS=0
CAP_MEM_KB=""
CAP_FREE_KIB=""
CAP_FS=""

die_usage() {
  echo "bootstrap.sh: $*" >&2
  exit 2
}

fail() {
  echo "bootstrap.sh: $*" >&2
  exit 1
}

[ -f "$SRC/bootstrap-validators.sh" ] ||
  die_usage "missing source file $SRC/bootstrap-validators.sh: run this from a complete checkout"
# shellcheck source-path=SCRIPTDIR source=bootstrap-validators.sh
. "$SRC/bootstrap-validators.sh"

cleanup() {
  if [ -n "$STAGE" ]; then
    rm -rf "$STAGE"
  fi
}
trap cleanup EXIT

plan() {
  printf 'plan: %s\n' "$*"
}

# step <plan text> <command...>: prints the plan line on --dry-run, runs the command otherwise.
step() {
  local description="$1"
  shift
  if [ "$DRY" = 1 ]; then
    plan "$description"
  else
    "$@"
  fi
}

# ---------------------------------------------------------------- arguments and validation

need_value() {
  [ "$#" -ge 2 ] || die_usage "$1 needs a value"
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dry-run) DRY=1; shift ;;
      --jenkins-ip) need_value "$@"; JENKINS_IP="$2"; shift 2 ;;
      --authorized-key) need_value "$@"; KEY_FILE="$2"; shift 2 ;;
      --tunnel-id) need_value "$@"; TUNNEL_ID="$2"; shift 2 ;;
      --console-host) need_value "$@"; CONSOLE_HOST="$2"; shift 2 ;;
      --api-host) need_value "$@"; API_HOST="$2"; shift 2 ;;
      --socket-host) need_value "$@"; SOCKET_HOST="$2"; shift 2 ;;
      --mysql-image) need_value "$@"; MYSQL_IMAGE="$2"; shift 2 ;;
      --redis-image) need_value "$@"; REDIS_IMAGE="$2"; shift 2 ;;
      --mailpit-image) need_value "$@"; MAILPIT_IMAGE="$2"; shift 2 ;;
      --cloudflared-image) need_value "$@"; CLOUDFLARED_IMAGE="$2"; shift 2 ;;
      --registry) need_value "$@"; REGISTRY="$2"; shift 2 ;;
      -*) die_usage "unknown flag $1" ;;
      *)
        [ -z "$ENV_NAME" ] || die_usage "more than one environment given ($ENV_NAME, $1)"
        ENV_NAME="$1"
        shift
        ;;
    esac
  done
}

# One ssh-ed25519 line, no options, comment exactly fleetbase-deploy-uat, not micro-erp's key.
validate_key() {
  local lines
  [ -n "$KEY_FILE" ] || die_usage "--authorized-key <file> is required"
  [ -f "$KEY_FILE" ] || die_usage "--authorized-key: $KEY_FILE is not a file"
  lines="$(grep -c . "$KEY_FILE" || true)"
  [ "$lines" = 1 ] || die_usage "--authorized-key: $KEY_FILE must hold exactly one public key line"
  KEY_LINE="$(grep . "$KEY_FILE")"
  [[ "$KEY_LINE" =~ ^ssh-ed25519\ [A-Za-z0-9+/]+=*\ fleetbase-deploy-uat$ ]] ||
    die_usage "--authorized-key: expected one line 'ssh-ed25519 <key> fleetbase-deploy-uat' with no options"
  KEY_B64="$(printf '%s' "$KEY_LINE" | cut -d' ' -f2)"
  if [ -f "$ROOT$MICROERP_KEYS" ] && grep -qF -- "$KEY_B64" "$ROOT$MICROERP_KEYS"; then
    die_usage "--authorized-key: this key is already authorized for micro-erp in $MICROERP_KEYS: generate a key for Fleetbase"
  fi
}

# INSTALL_ROOT redirects every write. Root with it set is a mistake outside the tests.
check_install_root() {
  [ -n "$ROOT" ] || return 0
  [ "$(id -u)" = 0 ] || return 0
  [ "${FLEETBASE_TEST_MODE:-}" = 1 ] ||
    die_usage "INSTALL_ROOT is set and this is root: every write would go under $ROOT, not the real host. Unset INSTALL_ROOT (it is for the tests)"
}

# Before the host checks, so a forgotten sudo is not reported as a problem of the host.
require_root() {
  [ "$DRY" = 1 ] || [ -n "$ROOT" ] || [ "$(id -u)" = 0 ] ||
    die_usage "run as root (or add --dry-run to see what would change)"
}

# A host keeps the environment it was bootstrapped for.
check_existing_environment() {
  local current
  [ -f "$ROOT$CONFIG/environment" ] || return 0
  current="$(tr -d '[:space:]' < "$ROOT$CONFIG/environment")"
  [ "$current" = uat ] ||
    die_usage "this host is $current, not uat: $CONFIG/environment is never changed by bootstrap"
}

check_existing_user() {
  local entry home
  entry="$(getent passwd "$STACK_USER" || true)"
  USER_EXISTS=0
  [ -n "$entry" ] || return 0
  USER_EXISTS=1
  home="$(printf '%s' "$entry" | cut -d: -f6)"
  [ "$home" = "$STACK_HOME" ] ||
    die_usage "user $STACK_USER exists with home $home, expected $STACK_HOME: fix it by hand first"
}

# ---------------------------------------------------------------- coexistence with micro-erp

print_capacity() {
  echo "capacity: MemAvailable $CAP_MEM_KB kB, $CAP_FREE_KIB KiB free on $CAP_FS"
}

# The filesystem that holds (or will hold) the stack home: the nearest existing ancestor.
read_capacity() {
  local path="$ROOT$STACK_HOME" line
  while [ ! -e "$path" ] && [ "$path" != "/" ] && [ "$path" != "." ]; do
    path="$(dirname "$path")"
  done
  CAP_MEM_KB="$(awk '/^MemAvailable:/ { print $2 }' "$MEMINFO")"
  line="$("$DF" -Pk "$path" | awk 'NR == 2 { print $4, $6 }')"
  CAP_FREE_KIB="${line%% *}"
  CAP_FS="${line#* }"
  [[ "$CAP_MEM_KB" =~ ^[0-9]+$ ]] || die_usage "cannot read MemAvailable from $MEMINFO"
  [[ "$CAP_FREE_KIB" =~ ^[0-9]+$ ]] || die_usage "cannot read the free disk space of $path"
}

# Prints the numbers on every run; refuses below the limits on the first install only.
check_capacity() {
  read_capacity
  [ "$USER_EXISTS" = 0 ] || return 0
  local problem=""
  [ "$CAP_FREE_KIB" -ge "$MIN_FREE_KIB" ] || problem="$CAP_FREE_KIB KiB free on $CAP_FS, below 40 GiB"
  [ "$CAP_MEM_KB" -ge "$MIN_MEM_KB" ] || problem="MemAvailable $CAP_MEM_KB kB is below 6 GiB"
  [ -z "$problem" ] || { print_capacity; die_usage "refused: $problem"; }
}

# Fleetbase's own listener (a re-run) is fine; anything else on its ports is refused.
check_ports() {
  local port listing line uid own=""
  command -v "$SS" > /dev/null || die_usage "ss (iproute2) is required to check the loopback ports"
  [ "$USER_EXISTS" = 0 ] || own="$(id -u "$STACK_USER")"
  for port in $LOOPBACK_PORTS; do
    listing="$("$SS" -Hltne "sport = :$port")" || die_usage "ss failed while checking port $port"
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      uid="$(printf '%s' "$line" | sed -n 's/.*[[:space:]]uid:\([0-9][0-9]*\).*/\1/p')"
      [ -z "$own" ] || [ "$uid" != "$own" ] || continue
      die_usage "port $port is in use by uid ${uid:-unknown}: Fleetbase needs 127.0.0.1:$port"
    done <<< "$listing"
  done
}

# check_subid_file <subuid|subgid>: an existing range of the stack user must not overlap another
# user's range in the same file.
check_subid_file() {
  local file="$ROOT/etc/$1" other
  [ -f "$file" ] || return 0
  grep -q "^$STACK_USER:" "$file" || return 0
  other="$(awk -F: -v u="$STACK_USER" '
    NF >= 3 && $1 !~ /^#/ { n++; name[n] = $1; s[n] = $2; e[n] = $2 + $3 }
    END {
      for (i = 1; i <= n; i++) if (name[i] == u)
        for (j = 1; j <= n; j++)
          if (name[j] != u && s[j] < e[i] && s[i] < e[j]) { print name[j]; exit }
    }' "$file")"
  [ -z "$other" ] || die_usage "refused: the $1 range of $STACK_USER overlaps the range of $other in /etc/$1"
}

# Every path this script would write. The unit directory is left out while the user has no uid yet.
planned_paths() {
  local rel name
  echo "$CONFIG"
  for rel in environment expected.env image-registry ssh ssh/authorized_keys api-common.env mysql-initdb.d \
    mysql-initdb.d/10-fleetbase-sandbox.sql mysql-initdb.d/20-fleetbase-storefront.sql console \
    console/fleetbase.config.json rendered env registry; do
    echo "$CONFIG/$rel"
  done
  echo "$STACK_HOME"
  for rel in state state/bundles .config .local .cache; do
    echo "$STACK_HOME/$rel"
  done
  echo "$DEPLOY_BIN"
  echo "$LIB_DIR"
  echo "$LIB_DIR/apply-fleetbase.sh"
  echo "$AGENT_CONF"
  for name in agent.hcl policy.hcl "$AGENT_SRC"/*.ctmpl; do
    echo "$AGENT_CONF/$(basename "$name")"
  done
  echo "$AGENT_UNIT_PATH"
  echo "$SSHD_DROPIN"
  [ -n "$UNIT_DIR" ] || return 0
  echo "$UNIT_DIR"
  for name in "$QUADLET_SRC"/*; do
    echo "$UNIT_DIR/$(basename "$name")"
  done
  for name in $DEPLOYED_UNITS $THIRD_PARTY_UNITS; do
    echo "$UNIT_DIR/$name.container.d"
  done
  for name in $THIRD_PARTY_UNITS; do
    echo "$UNIT_DIR/$name.container.d/10-image.conf"
  done
}

# refuse_if_inside <resolved path> <resolved micro-erp path> <planned path> <micro-erp path to show>
refuse_if_inside() {
  case "$1" in
    "$2" | "$2"/*) die_usage "refused: $3 resolves into micro-erp's $4: nothing was changed" ;;
  esac
}

# A planned path that resolves into micro-erp's files (a symlink), or an existing one that belongs to
# user microerp, is refused. `realpath -m` and `stat -c` are the GNU ones: the VM is Debian.
check_micro_erp_paths() {
  local path resolved prefix forbidden="" owner uid
  for prefix in $MICROERP_PATHS; do
    forbidden="$forbidden $(realpath -m -- "$ROOT$prefix")"
  done
  uid="$(id -u "$MICROERP_USER" 2> /dev/null || true)"
  if [ -n "$uid" ]; then
    forbidden="$forbidden $(realpath -m -- "$ROOT$UNIT_ROOT/$uid")"
  fi
  while IFS= read -r path; do
    resolved="$(realpath -m -- "$ROOT$path")"
    for prefix in $forbidden; do
      refuse_if_inside "$resolved" "$prefix" "$path" "${prefix#"$ROOT"}"
    done
    if [ -e "$ROOT$path" ] || [ -L "$ROOT$path" ]; then
      owner="$(stat -c %U -- "$ROOT$path")"
      [ "$owner" != "$MICROERP_USER" ] || die_usage "refused: $path belongs to user $MICROERP_USER: nothing was changed"
    fi
  done <<< "$(planned_paths)"
}

check_micro_erp_files() {
  [ -f "$ROOT$REGISTRIES_DROPIN" ] ||
    die_usage "refused: the registries drop-in of micro-erp is missing: run micro-erp's bootstrap first ($REGISTRIES_DROPIN)"
  check_ca
  check_micro_erp_paths
}

# micro-erp makes $AGENT_DIR 0700 root: a dry run by another user cannot see the CA and says so.
# A directory that does not exist is a missing CA, whoever asks.
check_ca() {
  [ ! -f "$ROOT$CA_PATH" ] || return 0
  if [ "$DRY" = 1 ] && [ "$(id -u)" != 0 ] && [ -d "$ROOT$AGENT_DIR" ] && [ ! -x "$ROOT$AGENT_DIR" ]; then
    echo "bootstrap.sh: the OpenBao CA could not be checked: $AGENT_DIR is not readable by this user (run the dry run with sudo to check it)" >&2
    return 0
  fi
  die_usage "refused: the OpenBao CA $CA_PATH is missing: micro-erp's bootstrap installs it"
}

# The unit directory is named by the stack user's uid (none to check before the user exists).
peek_unit_dir() {
  local uid
  uid="$(getent passwd "$STACK_USER" | cut -d: -f3 || true)"
  if [[ "$uid" =~ ^[1-9][0-9]*$ ]]; then UNIT_DIR="$UNIT_ROOT/$uid"; fi
}

validate_all() {
  [ "$ENV_NAME" = uat ] || die_usage "environment must be uat, got: '$ENV_NAME'"
  [ -n "$JENKINS_IP" ] || die_usage "--jenkins-ip <ipv4> is required (the CI host, the only address the deploy key is accepted from)"
  validate_ipv4 "$JENKINS_IP"
  validate_key
  [ -n "$TUNNEL_ID" ] || die_usage "--tunnel-id <uuid> is required"
  validate_uuid "$TUNNEL_ID"
  validate_host --console-host "$CONSOLE_HOST"
  validate_host --api-host "$API_HOST"
  validate_host --socket-host "$SOCKET_HOST"
  validate_image --mysql-image "$MYSQL_IMAGE"
  validate_image --redis-image "$REDIS_IMAGE"
  validate_image --mailpit-image "$MAILPIT_IMAGE"
  validate_image --cloudflared-image "$CLOUDFLARED_IMAGE"
  [ -n "$REGISTRY" ] || die_usage "--registry <host:port> is required (the registry of the Fleetbase images)"
  validate_registry "$REGISTRY"
  validate_bao_addr
  check_existing_environment
  check_existing_user
  check_capacity
  check_ports
  check_subid_file subuid
  check_subid_file subgid
  peek_unit_dir
  check_micro_erp_files
}

require_sources() {
  local file
  for file in "$SRC/fleetbase-deploy" "$SRC/sshd-fleetbase.conf" "$AGENT_SRC/apply-fleetbase.sh" \
    "$AGENT_SRC/agent.hcl" "$AGENT_SRC/policy.hcl" "$AGENT_SRC/$AGENT_UNIT.service" \
    "$ENV_SRC/api-common.env" "$INITDB_SRC/10-fleetbase-sandbox.sql" "$INITDB_SRC/20-fleetbase-storefront.sql"; do
    [ -f "$file" ] || die_usage "missing source file $file: run this from a complete checkout"
  done
  [ -d "$QUADLET_SRC" ] || die_usage "missing $QUADLET_SRC: run this from a complete checkout"
  for file in runuser setsid; do
    command -v "$file" > /dev/null || die_usage "$file (util-linux) is required"
  done
}

# ---------------------------------------------------------------- writing helpers

# refuse_symlinks <path>: stops when the path, or any directory above it down from the stack home,
# is a symlink. The stack user owns parts of that tree and could swap a directory for a link to /etc
# between two runs; a privileged chown or chmod would then follow it.
refuse_symlinks() {
  local path="$1" current="$ROOT$STACK_HOME" rest part
  case "$path" in
    "$STACK_HOME" | "$STACK_HOME"/*) ;;
    *) return 0 ;;
  esac
  [ ! -L "$current" ] || fail "refusing $current: it is a symlink (bootstrap never follows links under $STACK_HOME)"
  rest="${path#"$STACK_HOME"}"
  while [ -n "$rest" ]; do
    rest="${rest#/}"
    part="${rest%%/*}"
    [ -n "$part" ] || break
    rest="${rest#"$part"}"
    current="$current/$part"
    [ ! -L "$current" ] || fail "refusing $current: it is a symlink (bootstrap never follows links under $STACK_HOME)"
  done
}

# ensure_dir <path> <mode> <owner[:group]>
ensure_dir() {
  local path="$1" mode="$2" owner="$3"
  if [ "$DRY" = 1 ]; then
    plan "mkdir $path $mode $owner"
    return 0
  fi
  refuse_symlinks "$path"
  mkdir -p "$ROOT$path"
  chown -h "$owner" "$ROOT$path"
  # chmod follows links and has no no-follow flag: only a verified directory gets one.
  [ ! -L "$ROOT$path" ] || fail "refusing $ROOT$path: it is a symlink"
  chmod "$mode" "$ROOT$path"
}

# ensure_user_dir <path> <mode>: for a directory INSIDE a tree the stack user owns (state/bundles).
# Root never chmods or chowns there (the user could swap it for a symlink): the user does it.
ensure_user_dir() {
  local path="$1" mode="$2"
  if [ "$DRY" = 1 ]; then
    plan "mkdir $ROOT$path $mode as $STACK_USER"
    return 0
  fi
  refuse_symlinks "$path"
  as_stack_user mkdir -p "$ROOT$path"
  as_stack_user chmod "$mode" "$ROOT$path"
}

# as_stack_user <command...>: runs it as the stack user, from / (the operator's checkout is in a home
# the stack user cannot enter). The subshell keeps bootstrap's own working directory.
as_stack_user() {
  (cd / && runuser -u "$STACK_USER" -- "$@")
}

# put_file <source file, or - for stdin> <path> <mode> <owner[:group]>
# Written next to the target and renamed into place, private until it has its final owner and mode.
put_file() {
  local source="$1" path="$2" mode="$3" owner="$4" tmp
  if [ "$DRY" = 1 ]; then
    [ "$source" != - ] || cat > /dev/null
    plan "write $path $mode $owner"
    return 0
  fi
  refuse_symlinks "$path"
  tmp="$ROOT$path.new.$$"
  if [ "$source" = - ]; then
    cat > "$tmp"
  else
    cp "$source" "$tmp"
  fi
  chown -h "$owner" "$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$ROOT$path"
}

image_dropin() {
  printf '[Container]\nImage=%s\n' "$1"
}

image_of() {
  case "$1" in
    mysql) printf '%s' "$MYSQL_IMAGE" ;;
    redis) printf '%s' "$REDIS_IMAGE" ;;
    mailpit) printf '%s' "$MAILPIT_IMAGE" ;;
    cloudflared) printf '%s' "$CLOUDFLARED_IMAGE" ;;
  esac
}

# ---------------------------------------------------------------- steps

# Range after the highest one in a subuid/subgid file (65536 ids, from 100000 on an empty file).
free_range() {
  local file="$1"
  if [ ! -f "$file" ]; then
    echo "100000-165535"
    return 0
  fi
  awk -F: 'BEGIN { next_free = 100000 }
    NF >= 3 { end = $2 + $3; if (end > next_free) next_free = end }
    END { printf "%d-%d\n", next_free, next_free + 65535 }' "$file"
}

# ensure_subids <file name under /etc> <usermod flag>
ensure_subids() {
  local file="$ROOT/etc/$1" flag="$2" range
  if [ -f "$file" ] && grep -q "^$STACK_USER:" "$file"; then
    return 0
  fi
  range="$(free_range "$file")"
  step "usermod $flag $range $STACK_USER" usermod "$flag" "$range" "$STACK_USER"
}

create_user() {
  if [ "$USER_EXISTS" = 0 ]; then
    step "useradd $STACK_USER (home $STACK_HOME, shell /bin/sh, no sudo)" \
      useradd --no-create-home --home-dir "$STACK_HOME" --shell /bin/sh \
      --comment "fleetbase stack" "$STACK_USER"
  fi
  step "usermod --lock $STACK_USER (no password login; the key still works)" usermod --lock "$STACK_USER"
  ensure_subids subuid --add-subuids
  ensure_subids subgid --add-subgids
  step "loginctl enable-linger $STACK_USER" loginctl enable-linger "$STACK_USER"
}

# A dry run on a fresh host has no user yet and plans with a placeholder; a real run without one after
# useradd stops.
resolve_unit_dir() {
  local uid
  uid="$(getent passwd "$STACK_USER" | cut -d: -f3)" || uid=""
  if [ -z "$uid" ]; then
    [ "$DRY" = 1 ] || fail "user $STACK_USER has no uid after useradd"
    UNIT_DIR="$UNIT_ROOT/<uid of $STACK_USER>"
    return 0
  fi
  [[ "$uid" =~ ^[1-9][0-9]*$ ]] || fail "user $STACK_USER has uid '$uid': expected a non-root numeric uid"
  STACK_UID="$uid"
  UNIT_DIR="$UNIT_ROOT/$uid"
}

# The JSON the console reads at run time; hosts are validated lowercase host names, so no escaping.
console_config() {
  printf '{\n    "API_HOST": "https://%s",\n    "SOCKETCLUSTER_HOST": "%s",\n    "SOCKETCLUSTER_PORT": "443",\n    "SOCKETCLUSTER_SECURE": "true"\n}\n' \
    "$API_HOST" "$SOCKET_HOST"
}

install_config_files() {
  local file
  printf 'uat\n' | put_file - "$CONFIG/environment" 0644 root:root
  printf '%s\n' "$REGISTRY" | put_file - "$REGISTRY_FILE" 0644 root:root
  printf 'EXPECTED_TUNNEL_ID=%s\nEXPECTED_CONSOLE_HOST=%s\nEXPECTED_API_HOST=%s\nEXPECTED_SOCKET_HOST=%s\n' \
    "$(printf '%s' "$TUNNEL_ID" | tr 'A-F' 'a-f')" "$CONSOLE_HOST" "$API_HOST" "$SOCKET_HOST" |
    put_file - "$CONFIG/expected.env" 0644 root:root
  printf 'restrict,from="%s",command="%s" %s\n' "$JENKINS_IP" "$DEPLOY_BIN" "$KEY_LINE" |
    put_file - "$CONFIG/ssh/authorized_keys" 0644 root:root
  put_file "$ENV_SRC/api-common.env" "$CONFIG/api-common.env" 0644 root:root
  for file in "$INITDB_SRC"/*; do
    put_file "$file" "$CONFIG/mysql-initdb.d/$(basename "$file")" 0644 root:root
  done
  console_config | put_file - "$CONFIG/console/fleetbase.config.json" 0644 root:root
}

install_config() {
  local dir
  ensure_dir "$CONFIG" 0755 root:root
  for dir in ssh mysql-initdb.d console; do ensure_dir "$CONFIG/$dir" 0755 root:root; done
  install_config_files
  ensure_dir "$CONFIG/rendered" 0700 root:root
  ensure_dir "$CONFIG/env" 0750 "root:$STACK_USER"
  ensure_dir "$CONFIG/registry" 2750 "root:$STACK_USER"
}

install_stack_dirs() {
  # The home is root-owned (group: the stack user, read and enter only). The user owns state (bundles,
  # links, deploy lock) and the homes rootless Podman uses (.config, .local, .cache).
  ensure_dir "$STACK_HOME" 0750 "root:$STACK_USER"
  ensure_dir "$STACK_HOME/state" 0750 "$STACK_USER:$STACK_USER"
  ensure_user_dir "$STACK_HOME/state/bundles" 0750
  ensure_dir "$STACK_HOME/.local" 0700 "$STACK_USER:$STACK_USER"
  ensure_dir "$STACK_HOME/.cache" 0700 "$STACK_USER:$STACK_USER"
  ensure_dir "$STACK_HOME/.config" 0700 "$STACK_USER:$STACK_USER"
}

# Units are root-owned, so a deploy never rewrites them; only the five drop-in directories of the
# deployed units belong to the stack user (fleetbase-deploy writes their digests there).
install_unit_dirs() {
  local name
  ensure_dir /etc/containers/systemd 0755 root:root
  ensure_dir "$UNIT_ROOT" 0755 root:root
  ensure_dir "$UNIT_DIR" 0755 root:root
  for name in $DEPLOYED_UNITS; do
    ensure_dir "$UNIT_DIR/$name.container.d" 0755 "$STACK_USER:$STACK_USER"
  done
  for name in $THIRD_PARTY_UNITS; do ensure_dir "$UNIT_DIR/$name.container.d" 0755 root:root; done
}

# Units and drop-ins are staged first so the generator can judge them before the host changes.
stage_units() {
  local unit name
  STAGE="$(mktemp -d "${TMPDIR:-/tmp}/fleetbase-bootstrap.XXXXXX")"
  for unit in $VALIDATED_UNITS; do
    cp "$QUADLET_SRC/$unit" "$STAGE/$unit"
  done
  for name in $THIRD_PARTY_UNITS; do
    mkdir "$STAGE/$name.container.d"
    image_dropin "$(image_of "$name")" > "$STAGE/$name.container.d/10-image.conf"
  done
}

validate_units() {
  if [ "$DRY" = 1 ]; then
    plan "validate the units with the Quadlet generator --dryrun (the five deployed units skipped: no image until the first deploy)"
    return 0
  fi
  if [ "$GENERATOR" = skip ] || [ ! -x "$GENERATOR" ]; then
    echo "bootstrap.sh: warning: Quadlet generator $GENERATOR not available, units not validated" >&2
    return 0
  fi
  stage_units
  QUADLET_UNIT_DIRS="$STAGE" "$GENERATOR" --user --dryrun > /dev/null ||
    fail "the Quadlet generator refused the units in $QUADLET_SRC (see above); nothing was installed"
}

install_units() {
  local file name
  install_unit_dirs
  for file in "$QUADLET_SRC"/*; do
    name="$(basename "$file")"
    put_file "$file" "$UNIT_DIR/$name" 0644 root:root
  done
  for name in $THIRD_PARTY_UNITS; do
    image_dropin "$(image_of "$name")" | put_file - "$UNIT_DIR/$name.container.d/10-image.conf" 0644 root:root
  done
}

install_tools() {
  ensure_dir /usr/local/bin 0755 root:root
  ensure_dir "$LIB_DIR" 0755 root:root
  put_file "$SRC/fleetbase-deploy" "$DEPLOY_BIN" 0755 root:root
  put_file "$AGENT_SRC/apply-fleetbase.sh" "$LIB_DIR/apply-fleetbase.sh" 0700 root:root
}

install_agent() {
  local file name
  ensure_dir "$AGENT_CONF" 0700 root:root
  for file in "$AGENT_SRC/agent.hcl" "$AGENT_SRC/policy.hcl" "$AGENT_SRC"/*.ctmpl; do
    name="$(basename "$file")"
    sed -e "s#@BAO_ADDR@#$BAO_ADDR#g" -e "s#@REGISTRY@#$REGISTRY#g" "$file" | put_file - "$AGENT_CONF/$name" 0600 root:root
  done
  ensure_dir /etc/systemd/system 0755 root:root
  put_file "$AGENT_SRC/$AGENT_UNIT.service" "$AGENT_UNIT_PATH" 0644 root:root
}

reload_systemd() {
  step "systemctl daemon-reload" systemctl daemon-reload
  if [ "$DRY" = 1 ]; then
    plan "systemctl --user -M $STACK_USER@.host daemon-reload (generates the stack units)"
  elif ! systemctl --user -M "$STACK_USER@.host" daemon-reload; then
    echo "bootstrap.sh: warning: could not reload the $STACK_USER user manager; the first deploy does it" >&2
  fi
}

# The sshd config goes last: validated with sshd -t, and put back as it was when it does not pass.
install_sshd() {
  local dest="$ROOT$SSHD_DROPIN" backup=""
  ensure_dir /etc/ssh/sshd_config.d 0755 root:root
  if [ "$DRY" = 1 ]; then
    plan "write $SSHD_DROPIN 0644 root:root"
    plan "sshd -t, then systemctl reload ssh (restored and aborted when sshd -t fails)"
    return 0
  fi
  if [ -f "$dest" ]; then
    backup="$dest.bak.$$"
    cp "$dest" "$backup"
  fi
  put_file "$SRC/sshd-fleetbase.conf" "$SSHD_DROPIN" 0644 root:root
  if ! sshd -t; then
    if [ -n "$backup" ]; then mv -f "$backup" "$dest"; else rm -f "$dest"; fi
    fail "sshd -t rejected the new config: the previous one is back and sshd was not reloaded"
  fi
  [ -z "$backup" ] || rm -f "$backup"
  systemctl reload ssh
}

# The agent's templates do not depend on expected.env, so a changed host or tunnel would otherwise sit
# unapplied until the next KV rotation. When anything is staged, run apply-fleetbase.sh again now.
reapply_render() {
  if [ "$DRY" = 1 ]; then
    plan "apply-fleetbase.sh again on the staged render, when there is one: expected.env may have changed"
    return 0
  fi
  # A rendered file, not a snapshot.* directory a killed apply-fleetbase.sh left behind.
  if [ -z "$(find "$ROOT$CONFIG/rendered" -maxdepth 1 -type f -print -quit)" ]; then
    echo "bootstrap.sh: no staged render yet: the agent's first render applies expected.env"
    return 0
  fi
  echo "bootstrap.sh: expected.env was written: re-applying the staged render with apply-fleetbase.sh"
  FLEETBASE_CONFIG_DIR="$ROOT$CONFIG" FLEETBASE_TEMPLATE_DIR="$ROOT$AGENT_CONF" \
    FLEETBASE_USER="$STACK_USER" FLEETBASE_APPLY_LOCK="$ROOT/run/bao-agent-fleetbase/apply.lock" \
    "$ROOT$LIB_DIR/apply-fleetbase.sh" ||
    fail "apply-fleetbase.sh refused the staged render (see above): everything else is installed, the stack keeps the previous files. If the agent runs on older templates, restart $AGENT_UNIT and run bootstrap again"
}

# Every deploy and unit runs rootless Podman as the stack user: when this fails here, they all would.
# Podman reads the stack user's containers.conf, which can name helper binaries, so what it starts
# must not reach the operator's root session: a new session without a controlling terminal (setsid),
# no stdin, an empty environment but HOME, PATH and the runtime directory, stderr through a pipe, from
# /. Skipped with a warning while the user manager has not made the runtime directory yet (the
# runbook runs the same check by hand).
check_podman_as_user() {
  local runtime="/run/user/$STACK_UID" podman_bin
  if [ "$DRY" = 1 ]; then
    plan "podman info as $STACK_USER (XDG_RUNTIME_DIR=/run/user/<uid>): exit 1 when rootless Podman fails"
    return 0
  fi
  if [ ! -d "$ROOT$runtime" ]; then
    echo "bootstrap.sh: warning: $runtime does not exist yet, rootless Podman not checked: run the podman info check of the runbook" >&2
    return 0
  fi
  # Found on root's PATH, so the stack user's environment never picks the binary.
  podman_bin="$(command -v podman)" || fail "podman is not installed: rootless Podman not checked"
  (cd / && setsid -w runuser -u "$STACK_USER" -- env -i HOME="$STACK_HOME" PATH=/usr/local/bin:/usr/bin:/bin \
    XDG_RUNTIME_DIR="$runtime" "$podman_bin" info < /dev/null 2>&1 > /dev/null) | sed 's/^/podman info: /' >&2 ||
    fail "podman info fails as $STACK_USER (see above): every deploy would fail the same way. Everything else is installed"
}

print_next_steps() {
  cat <<EOF
bootstrap.sh: uat installed. Nothing was enabled or started. On a new host, next:
  1. write role_id and secret_id of AppRole fleetbase-vm-uat to $AGENT_CONF/ (0600)
  2. systemctl enable --now $AGENT_UNIT   (renders the env files, then try-restarts what changed)
EOF
}

main() {
  parse_args "$@"
  check_install_root
  require_root
  validate_all
  if [ "$DRY" = 1 ]; then
    printf 'restrict,from="%s",command="%s" %s\n' "$JENKINS_IP" "$DEPLOY_BIN" "$KEY_LINE"
  else
    require_sources
  fi
  print_capacity
  validate_units
  create_user
  resolve_unit_dir
  install_config
  install_stack_dirs
  install_units
  install_tools
  install_agent
  reload_systemd
  install_sshd
  reapply_render
  check_podman_as_user
  [ "$DRY" = 1 ] || print_next_steps
}

main "$@"
