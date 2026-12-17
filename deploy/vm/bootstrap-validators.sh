# shellcheck shell=bash
# bootstrap-validators.sh: the checks of bootstrap.sh's flag values and of BAO_ADDR. bootstrap.sh sources
# it from its own directory; it is never run on its own and never installed. Each check takes the value
# (and the flag, where one function serves several) and exits 2 through bootstrap's die_usage when the
# value is wrong. None of them reads or writes the host.

# validate_ipv4 <value of --jenkins-ip>
validate_ipv4() {
  local octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
  [[ "$1" =~ ^$octet\.$octet\.$octet\.$octet$ ]] ||
    die_usage "--jenkins-ip must be an IPv4 address (a.b.c.d), got: $1"
}

# validate_uuid <value of --tunnel-id>
validate_uuid() {
  local re='^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
  [[ "$1" =~ $re ]] ||
    die_usage "--tunnel-id must be a UUID, got: $1"
}

# validate_host <flag> <value>: lowercase only, as the Bao Agent guard compares them.
validate_host() {
  local re='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
  [[ "$2" =~ $re ]] || die_usage "$1 must be a lowercase host name"
}

# validate_image <flag> <value>: fully qualified and pinned by digest; a tag alone is refused.
validate_image() {
  local flag="$1" ref="$2" re='^[a-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$' name registry
  local message="$flag must be <registry>/<repo>@sha256:<64 hex>"
  [[ "$ref" =~ $re ]] || die_usage "$message"
  # The registry is the first path part of the name (before the @), and it must be there.
  name="${ref%@*}"
  registry="${name%%/*}"
  [ "$registry" != "$name" ] || die_usage "$message"
  case "$registry" in
    *.* | *:* | localhost) ;;
    *) die_usage "$message" ;;
  esac
}

# validate_registry <value of --registry>: <host>:<port>. The value goes into sed (the registry auth
# template) and into the file fleetbase-deploy reads, so nothing either would read as syntax.
validate_registry() {
  local re='^[a-z0-9]([a-z0-9.-]*[a-z0-9])?:[1-9][0-9]{0,4}$'
  local message="--registry must be <host>:<port> (a lowercase host name, a port 1-65535), got: $1"
  [[ "$1" =~ $re ]] || die_usage "$message"
  [ "${1##*:}" -le 65535 ] || die_usage "$message"
}

validate_bao_addr() {
  [ -n "${BAO_ADDR:-}" ] || die_usage "set BAO_ADDR to the OpenBao URL (https://host[:port])"
  # The value goes into sed and into agent.hcl: nothing sed or HCL would read as syntax.
  [[ "$BAO_ADDR" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] ||
    die_usage "BAO_ADDR must look like https://host[:port] (letters, digits, dots, dashes), got: $BAO_ADDR"
}
