# Fleetbase UAT stack on the shared VM

The UAT VM (`<vm-ip>`, Debian 13, rootless Podman) already runs the micro-erp UAT stack. Fleetbase runs next to
it as its own user, with its own units, secrets, agent, tunnel and deploy key, and changes nothing of micro-erp.
Deploys come through one forced SSH command that accepts image digests and nothing else.

A person runs every step here, in order. No agent and no pipeline does. Values in `<angle brackets>` are placeholders
(`<vm-ip>` is the address of this VM, `<nas-ip>` the address of the NAS that runs Jenkins), every `example.com` and
`example.internal` name stands for your own, and every digest shown is fake. Never put a secret in a command argument, a file outside `/dev/shm`, a ticket or a log.

Contents: [Layout](#layout), [Runbook](#runbook) (V0 to V9), [Re-running bootstrap](#re-running-bootstrap),
[Changing secrets](#changing-secrets), [Removal](#removal), [Troubleshooting](#troubleshooting),
[To confirm](#to-confirm-on-the-real-hosts).

## Layout

### Users

| User | Role |
|---|---|
| `admin` | Your admin account, sudo with a password. Runs bootstrap and the checks |
| `fleetbase` | Owns the rootless stack, only target of the forced command. Home `/var/lib/fleetbase`, shell `/bin/sh` (sshd runs the forced command through it), password locked, no sudo, lingering, own range of 65536 subordinate ids |
| `microerp` | The neighbour's stack user. Only looked at, never changed |

### Paths

| Path | Content | Owner, mode | Written by |
|---|---|---|---|
| `/usr/local/bin/fleetbase-deploy` | The forced command | root, 0755 | bootstrap |
| `/usr/local/lib/fleetbase/apply-fleetbase.sh` | Agent hook: checks, promotes and try-restarts | root, 0700 | bootstrap |
| `/etc/ssh/sshd_config.d/50-fleetbase.conf` | `Match User fleetbase`: root-owned key file, forced command, no forwarding, no TTY | root, 0644 | bootstrap |
| `/etc/fleetbase/environment` | `uat`: a deploy for anything else is refused | root, 0644 | bootstrap |
| `/etc/fleetbase/image-registry` | `<host>:<port>` of `--registry`, one line: where `fleetbase-deploy` pulls the four Fleetbase images from. Missing or malformed, every verb is refused | root, 0644 | bootstrap |
| `/etc/fleetbase/expected.env` | `EXPECTED_TUNNEL_ID`, `EXPECTED_CONSOLE_HOST`, `EXPECTED_API_HOST`, `EXPECTED_SOCKET_HOST`: what the rendered secrets must match | root, 0644 | bootstrap |
| `/etc/fleetbase/ssh/authorized_keys` | `restrict,from="<nas-ip>",command="/usr/local/bin/fleetbase-deploy" ssh-ed25519 <key> fleetbase-deploy-uat` | root, 0644 | bootstrap |
| `/etc/fleetbase/api-common.env` | Non-secret API settings. Must equal the copy in the bundle | root, 0644 | bootstrap |
| `/etc/fleetbase/mysql-initdb.d/10-fleetbase-sandbox.sql` | Creates the sandbox database. Must equal the copy in the bundle | root, 0644 | bootstrap |
| `/etc/fleetbase/console/fleetbase.config.json` | API and socket hosts the console reads at run time | root, 0644 | bootstrap |
| `/etc/fleetbase/rendered/` | Staged renders. The stack never reads them | root, 0700 | agent |
| `/etc/fleetbase/env/` | `api.env`, `mysql.env`, `socket.env`, `cloudflared.env`. Line 1 of each is `FLEETBASE_KV_VERSION=<n>` | dir `root:fleetbase` 0750, files `root:fleetbase` 0640 | agent hook |
| `/etc/fleetbase/registry/` | `auth.json` (pull credential) and `kv_version`, written last | dir `root:fleetbase` 2750, files `root:fleetbase` 0640 | agent hook |
| `/etc/fleetbase/tunnel-enabled` | Empty marker. Without it cloudflared does not start | root, 0644 | a person, at the cut-over |
| `/etc/containers/systemd/users/<uid of fleetbase>/` | The 13 Quadlet files, and the image pins `<unit>.container.d/10-image.conf` of `mysql`, `redis`, `mailpit`, `cloudflared` | root, 0644 | bootstrap |
| the same, pins of `application`, `queue`, `scheduler`, `console`, `socket` | Image pins of the deployed units, previous one kept as `10-image.conf.prev` | `fleetbase` (dir 0755) | `fleetbase-deploy` |
| `/etc/bao-agent/fleetbase/` | `agent.hcl`, `policy.hcl`, templates, `role_id`, `secret_id` | root, dir 0700, files 0600 | bootstrap; the two ids by a person |
| `/etc/systemd/system/bao-agent-fleetbase.service` | The agent (system unit). Runtime files in `/run/bao-agent-fleetbase/` (0700) | root, 0644 | bootstrap |
| `/var/lib/fleetbase/` | Home, not writable by the user itself | `root:fleetbase` 0750 | bootstrap |
| `/var/lib/fleetbase/state/` | `bundles/<64 hex>/`, links `current` and `previous`, `deploy.lock` | `fleetbase` 0750 | `fleetbase-deploy` |
| `/var/lib/fleetbase/.config`, `.local`, `.cache` | Rootless Podman | `fleetbase` 0700 | Podman |

Two files belong to micro-erp and are only required here: `/etc/containers/registries.conf.d/50-micro-erp.conf` and
`/etc/bao-agent/openbao-ca.pem`. `/etc/bao-agent` is 0700, so only root can read the CA.

### Units and ports

- Network `fleetbase`. Volumes `fleetbase-mysql-data`, `fleetbase-api-extensions`, `fleetbase-storage-app` (uploads).
  No script ever removes a volume.
- Containers `mysql`, `redis`, `mailpit`, `application`, `queue`, `scheduler`, `console`, `socket`, `cloudflared`.
  `application`, `queue` and `scheduler` run the same API image.
- The five deployed units have no image, so no service, until the first deploy. That deploy also starts MySQL, Redis
  and Mailpit.
- Published, on `127.0.0.1` only: API `18000`, console `18001`, socket `18002`, Mailpit UI `18025`. MySQL, Redis and
  the socket's internal port `8001` are never published.

### Bao Agent

`bao-agent-fleetbase` reads one secret, `kv/fleetbase/uat`, and stages five files. Its hook promotes them only when all
five carry the same KV version and their tunnel ID and hosts match `expected.env`. A refused render leaves the last
good files in place. The hook then try-restarts the units of each changed file: it never starts a stopped unit.

| File | Units try-restarted |
|---|---|
| `api.env` | `application`, `queue`, `scheduler` |
| `socket.env` | `socket` |
| `cloudflared.env` | `cloudflared` |
| `mysql.env`, `auth.json` | none |

The version stamp is part of each file, so **any** new version of `kv/fleetbase/uat` restarts `application`, `queue`,
`scheduler` and `socket`, and `cloudflared` when it runs.

### Verbs and exit codes

`fleetbase-deploy` reads only `$SSH_ORIGINAL_COMMAND`: at most 320 bytes of `[a-z0-9: ]`.

| Verb | What it does |
|---|---|
| `deploy uat <api> <console> <socket> <bundle>` | Four `sha256:<64 hex>` digests, in that order. Checks, pulls, migrates, switches, restarts the five deployed units, waits until healthy, prunes. Prints the four digests |
| `status` | Prints the digests that **run** now: one line each for `api`, `console`, `socket`, `bundle`, or `<name> not-running` |
| `health` | Prints `healthy` or `unhealthy`. On `unhealthy`, stderr names the failed probes: `pins`, `api`, `console`, `socket`, `mysql`, `redis` |
| `rollback` | Back to the previous four digests, once. Prints them. Never reverts a migration, an installed extension or its data |

| Exit | Meaning |
|---|---|
| 0 | Done, or healthy |
| 1 | `health` unhealthy, `status` incomplete, unhealthy after a rollback, or an unexpected error |
| 2 | Refused input, wrong environment, a missing or malformed `/etc/fleetbase/image-registry`, or run as root. Nothing ran |
| 3 | Another deploy held the lock for 300 s |
| 4 | Failed before any restart: secrets not rendered, disk below 10 GiB, pull, labels, bundle, drift, dependencies, or the previous image is gone |
| 5 | Restart or health failed after the switch. The new version stays in place: run `rollback` to go back |
| 6 | Never used on this host |
| 7 | `rollback` with no previous version |
| 8 | The migration failed or timed out (1800 s). Nothing was restarted, and a partly applied migration is not reverted |
| 255 | ssh itself failed |

No verb stops or restarts `cloudflared`, `mysql` or `redis`. A deploy only runs `start` on MySQL, Redis and Mailpit,
which does nothing when they run.

## Runbook

Three sessions stay open for the whole runbook. Each step names the one it needs. All of them run `bash`, and so does your
own machine:

| Session | How | Steps |
|---|---|---|
| **NAS** | `ssh root@<nas-ip>` | V0 (health), V1, V3, V4, V5, V6 step 1, V8, V9 |
| **VM root** | `ssh admin@<vm-ip>`, then `sudo -i` | V0, V6 step 6, V7, V8, V9 |
| **VM admin** | A second `ssh admin@<vm-ip>`, no `sudo -i` | V6 steps 2 to 5, and the bootstrap check of V9 |

V2 is in the browser. The blocks are made to be pasted whole. When one prints `STOP` or an error, do not paste the next.

Before you start, stop micro-erp's Jenkins deploys to UAT until the runbook ends. A micro-erp deploy changes the
process IDs that the checks below compare.

### Prepare: files, shells and helpers

**1. Copy the reviewed commit**, from your own machine, in a checkout that has it. The NAS gets the whole tree (it
builds the images), the VM only `deploy/`:

```sh
SHA=$(git rev-parse --verify '<commit>^{commit}') && echo "$SHA" &&
  git archive "$SHA" | ssh root@<nas-ip> 'mkdir ~/fleetbase-src && tar -x -C ~/fleetbase-src' &&
  ssh root@<nas-ip> "echo $SHA > ~/fleetbase-src/.commit" &&
  git archive "$SHA" deploy | ssh admin@<vm-ip> 'mkdir ~/fleetbase-src && tar -x -C ~/fleetbase-src' &&
  echo copied || echo 'STOP: not copied'
```

`mkdir` fails when the directory exists: move the old one away first, so two commits never mix.

**2. The NAS session.** First the OpenBao address:

```sh
set +o history
umask 022
export BAO_ADDR=https://openbao.example.internal:8200 BAO_CACERT=/etc/bao-agent/openbao-ca.pem
```

Then, on its own, the admin token. Paste it at the silent prompt:

```sh
read -rs BAO_TOKEN && export BAO_TOKEN
```

Check the tools. Every name must print a path:

```sh
command -v docker bao openssl ssh-keygen shred htpasswd python3 curl
```

Now the helpers. They hold no secret. `with_key` and `push_set` keep the key and the login on `/dev/shm` and shred them
when they end, also after a failure:

```sh
R=registry.example.internal:5000
IMAGES=(api console socket deploy-bundle)
OUT=/root/fleetbase-deploy
KH="$OUT/known_hosts"
CI=/var/lib/micro-erp-ci/shared          # micro-erp's CI credentials, only mounted read-only
AGENT=fleetbase-jenkins-agent:1
docker image inspect "$AGENT" > /dev/null 2>&1 || AGENT=jenkins-agent-dood:1
mkdir -p "$OUT"
SSH_OPTS=(-F /dev/null -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15
  -o ServerAliveInterval=30 -o ServerAliveCountMax=4 -o StrictHostKeyChecking=yes
  -o UserKnownHostsFile=/known_hosts -o GlobalKnownHostsFile=/dev/null)

# with_key <command...>: runs it in an agent container with the Fleetbase deploy key at /key/key.
with_key() (
  umask 077
  d="$(mktemp -d /dev/shm/fleetbase-ssh.XXXXXX)" || exit 1
  trap 'find "$d" -type f -exec shred -u {} +; rmdir "$d"' EXIT
  trap 'exit 130' HUP INT TERM
  bao kv get -field=deploy_ssh_key_uat kv/fleetbase/ci > "$d/key" && [ -s "$d/key" ] ||
    { echo 'cannot read the deploy key from OpenBao' >&2; exit 1; }
  chown -R 1000:1000 "$d"
  docker run --rm --network jenkins-agents -v "$d:/key:ro" -v "$KH:/known_hosts:ro" "$AGENT" "$@"
)

# fleet <verb...>: the forced command, exactly as the pipeline calls it.
fleet() { with_key ssh -i /key/key "${SSH_OPTS[@]}" fleetbase@<vm-ip> "$@"; }

# micro_ssh <ssh arguments...>: the same with micro-erp's own UAT key.
micro_ssh() {
  docker run --rm --network jenkins-agents -v "$CI:$CI:ro" -v "$KH:/known_hosts:ro" jenkins-agent-dood:1 \
    ssh -i "$CI/ssh/deploy_uat" "${SSH_OPTS[@]}" "$@"
}
micro_health() { micro_ssh microerp@<vm-ip> health; echo "exit $?"; }

# registry_digest <directory with a Docker config.json> <repository:tag>
registry_digest() {
  docker run --rm --network jenkins-agents -v "$1:/auth:ro" -e REGISTRY_AUTH_FILE=/auth/config.json "$AGENT" \
    skopeo inspect --format '{{.Digest}}' "docker://$R/$2"
}

# push_set <tag>: pushes the four images and writes their digests to $OUT/<tag>.digests.
push_set() (
  set -euo pipefail
  umask 077
  DOCKER_CONFIG="$(mktemp -d /dev/shm/fleetbase-docker.XXXXXX)"
  export DOCKER_CONFIG
  trap 'find "$DOCKER_CONFIG" -type f -exec shred -u {} +; rm -rf "$DOCKER_CONFIG"' EXIT
  trap 'exit 130' HUP INT TERM
  bao kv get -field=registry_push_password kv/fleetbase/ci |
    docker login "$R" -u fleetbase-push --password-stdin
  for n in "${IMAGES[@]}"; do docker push "$R/fleetbase-$n:$1"; done
  chown -R 1000:1000 "$DOCKER_CONFIG"
  for n in "${IMAGES[@]}"; do
    digest="$(registry_digest "$DOCKER_CONFIG" "fleetbase-$n:$1")"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
    printf '%s %s\n' "${n#deploy-}" "$digest"
  done > "$OUT/$1.digests.new"
  mv "$OUT/$1.digests.new" "$OUT/$1.digests"
  cat "$OUT/$1.digests"
)

# deploy_set <tag>: deploys the digests of $OUT/<tag>.digests.
deploy_set() {
  local digests
  mapfile -t digests < <(awk '{ print $2 }' "$OUT/$1.digests")
  fleet deploy uat "${digests[@]}"
}

# zot_install: checks the config in ~/zot-src, and only then runs micro-erp's installer.
zot_install() {
  local img
  img="$(sed -n 's/^Environment=ZOT_IMAGE=//p' ~/zot-src/zot.service)" && [ -n "$img" ] &&
    docker run --rm --user 65532:65532 -v /etc/zot:/etc/zot:ro \
      --mount "type=bind,src=$HOME/zot-src/config.json,dst=/new/config.json,readonly" "$img" verify /new/config.json &&
    ~/zot-src/install.sh && echo 'zot config installed' || echo 'STOP: the Zot install did not finish'
}

# zot_users add|remove: writes or drops the two Fleetbase users. Every other line stays, and the file changes in one rename.
zot_users() (
  set -euo pipefail
  umask 077
  [[ "${1-}" =~ ^(add|remove)$ ]]
  tmp="$(mktemp /etc/zot/.htpasswd.XXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  grep -v -e '^fleetbase-push:' -e '^fleetbase-pull:' -e '^$' /etc/zot/htpasswd > "$tmp"
  if [ "$1" = add ]; then
    push="$(bao kv get -field=registry_push_password kv/fleetbase/ci)"
    pull="$(bao kv get -field=registry_pull_password kv/fleetbase/uat)"
    [ "${#push}" -ge 32 ] && [ "${#pull}" -ge 32 ] || { echo 'a password is missing' >&2; exit 1; }
    printf '%s' "$push" | htpasswd -niB -C 10 fleetbase-push | grep -v '^$' >> "$tmp"
    printf '%s' "$pull" | htpasswd -niB -C 10 fleetbase-pull | grep -v '^$' >> "$tmp"
  fi
  chown root:65532 "$tmp"
  chmod 0640 "$tmp"
  mv -f "$tmp" /etc/zot/htpasswd
)
```

Call `push_set`, `test_set`, `zot_users` and `rotate_mysql` on their own line, never before `&&` or `||` or in an `if`: bash would
then ignore their `set -e`.

`fleetbase-jenkins-agent:1` arrives with the pipeline files (`ci/`). Until the NAS has it, the block above uses
micro-erp's agent image, which has the same tools and user.

**3. Pin the VM's host key.** micro-erp's checkout on the NAS already holds the key of this VM:

```sh
grep '^<vm-ip> ssh-ed25519 ' <micro-erp checkout>/ci/known_hosts > "$KH" && chmod 0644 "$KH"
ssh-keygen -lf "$KH"
```

On the VM's **console**, not over ssh:

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Both must show the same `SHA256:` fingerprint. If they differ, stop. Never replace the pinned line with a new scan
until you know why the key changed.

**4. The two VM sessions.** Open VM admin and leave it: it needs no setup before V6. In VM root:

```sh
set +o history
export BAO_ADDR=https://openbao.example.internal:8200 BAO_CACERT=/etc/bao-agent/openbao-ca.pem
```

```sh
read -rs BAO_TOKEN && export BAO_TOKEN
```

`bao` needs the root session, because only root can read the CA. Never turn TLS verification off. The helpers:

```sh
# fb <command...>: runs it as the stack user, from / and with its runtime directory.
fb() (cd / && sudo -u fleetbase XDG_RUNTIME_DIR="/run/user/$(id -u fleetbase)" "$@")

# neighbour: micro-erp's process and image IDs. neighbour_same compares them with the recorded ones.
neighbour() {
  systemctl --user -M microerp@.host show -p Id,MainPID \
    postgres.service keycloak.service api.service web.service cloudflared.service
  (cd / && sudo -u microerp XDG_RUNTIME_DIR="/run/user/$(id -u microerp)" podman images --no-trunc --format '{{.ID}}') | sort
}
neighbour_same() { diff /root/fleetbase-neighbour.before <(neighbour) && echo 'micro-erp unchanged'; }

# mark, then restarted: the Fleetbase units that were (re)started since mark.
stack() {
  local u
  for u in application queue scheduler console socket mysql redis mailpit cloudflared; do
    echo "$u $(systemctl --user -M fleetbase@.host show -p ActiveEnterTimestampMonotonic --value "$u.service")"
  done
}
mark() { BEFORE="$(stack)"; T0="$(date '+%F %T')"; }
restarted() { diff <(printf '%s\n' "$BEFORE") <(stack) | sed -n 's/^> \([a-z]*\) .*/\1/p'; }

kv_version() { bao kv metadata get "$1" | awk '$1 == "current_version" { print $2 }'; }

# render_now: restarts the agent, so it reads a fresh KV write or new templates at once. Never while its hook runs.
render_now() {
  flock -n /run/bao-agent-fleetbase/apply.lock systemctl restart bao-agent-fleetbase ||
    echo 'nothing restarted, or the restart failed: wait for the running hook, then try again'
}

# mysql_as <user> <password>: runs the SQL on stdin. The password travels on stdin too, never in argv.
mysql_as() {
  { printf '%s\n' "$2"; cat; } |
    fb podman exec -i mysql sh -c 'IFS= read -r MYSQL_PWD; export MYSQL_PWD; exec mysql -N -u "$1"' sh "$1"
}
```

`render_now` is only for a new KV version or a new template. When the staged files do not change, the agent probably does
not run its hook again. To apply what is already staged, run the hook by hand, in VM root. It needs nothing from the
service, takes the same lock (it waits up to 15 minutes for a running hook), and a repeat is safe:

```sh
/usr/local/lib/fleetbase/apply-fleetbase.sh; echo "exit $?"
```

When the runbook ends, or when you stop for the day, run `unset BAO_TOKEN` in NAS and VM root.

### V0. Capacity and prerequisites

VM root:

```sh
grep MemAvailable /proc/meminfo; df -h /var/lib
command -v runuser setsid podman bao flock loginctl curl sshd ss timeout
podman --version
ls -l /etc/containers/registries.conf.d/50-micro-erp.conf /etc/bao-agent/openbao-ca.pem
```

Expect at least 6 GiB (6291456 kB) available, at least 40 GiB free, ten paths, Podman 5.0 or newer, and both files. If
one of the two files is missing, run micro-erp's bootstrap first.

Record micro-erp as it is now:

```sh
neighbour > /root/fleetbase-neighbour.before
cat /root/fleetbase-neighbour.before
```

Expect five `Id=`/`MainPID=` pairs. NAS:

```sh
micro_health
```

Expect `healthy` and `exit 0`. If not, stop: fix micro-erp first.

From here on, the **neighbour check** means: `neighbour_same` in VM root prints `micro-erp unchanged`, and
`micro_health` in NAS prints `healthy` and `exit 0`. Run it after every bootstrap, deploy and rollback.
micro-erp's `cloudflared` can restart by itself when its health check fails. If only that line differs, find the restart
in micro-erp's journal, then record again.

### V1. Deploy key and push password

NAS. This creates `kv/fleetbase/ci` with its two values: the private deploy key and the password of the Zot user
`fleetbase-push`.

```sh
(
  set -euo pipefail
  umask 077
  d="$(mktemp -d /dev/shm/fleetbase-ci.XXXXXX)"
  trap 'find "$d" -type f -exec shred -u {} +; rmdir "$d"' EXIT
  trap 'exit 130' HUP INT TERM
  ssh-keygen -q -t ed25519 -N '' -C fleetbase-deploy-uat -f "$d/deploy_uat"
  v="$(openssl rand -hex 32)"
  printf '%s' "$v" > "$d/registry_push_password"
  bao kv put -cas=0 kv/fleetbase/ci \
    deploy_ssh_key_uat=@"$d/deploy_uat" registry_push_password=@"$d/registry_push_password"
  install -m 0644 "$d/deploy_uat.pub" /root/fleetbase-deploy/fleetbase-deploy-uat.pub
)
bao kv get -format=json kv/fleetbase/ci | python3 -c 'import json,sys; print(sorted(json.load(sys.stdin)["data"]["data"]))'
```

Expect `['deploy_ssh_key_uat', 'registry_push_password']`: names, no values. `-cas=0` refuses to write when the secret
already exists. In that case keep what is there. The private key keeps its final newline, because OpenSSH needs it.

Copy the public key to the VM through your own machine:

```sh
scp root@<nas-ip>:fleetbase-deploy/fleetbase-deploy-uat.pub .
scp fleetbase-deploy-uat.pub admin@<vm-ip>:fleetbase-src/
```

### V2. Cloudflare tunnel

In the dashboard (Zero Trust, Networks, Tunnels) create a tunnel of type Cloudflared named `fleetbase-uat`.

- Add no public hostname. Routing is part of the cut-over.
- Note the tunnel ID, a UUID. It is not secret and goes to bootstrap in V6.
- The token is the long `eyJ...` string in the install command shown. Do not run that command. Copy only the token, at
  the prompt of V3.
- Do not create `/etc/fleetbase/tunnel-enabled`.

### V3. Stack secrets

NAS. One write with all eight keys. It generates the password of the Zot user `fleetbase-pull`, which V4 reads
back. It asks for the tunnel token at a silent prompt. No stored value ends in a newline: the agent hook would refuse
it.

```sh
(
  set -euo pipefail
  umask 077
  d="$(mktemp -d /dev/shm/fleetbase-kv.XXXXXX)"
  trap 'find "$d" -type f -exec shred -u {} +; rmdir "$d"' EXIT
  trap 'exit 130' HUP INT TERM
  store() { [ -n "$2" ] && printf '%s' "$2" > "$d/$1"; }
  v="$(openssl rand -base64 32)"; store APP_KEY "base64:$v"
  v="$(openssl rand -hex 24)"; store MYSQL_ROOT_PASSWORD "$v"
  v="$(openssl rand -hex 24)"; store MYSQL_PASSWORD "$v"
  v="$(openssl rand -hex 32)"; store SOCKETCLUSTER_AUTH_KEY "$v"
  v="$(openssl rand -hex 32)"; store registry_pull_password "$v"
  IFS= read -rsp 'Paste the tunnel token: ' v; echo
  [[ "$v" =~ ^[A-Za-z0-9+/=_-]+$ ]] || { echo 'not a tunnel token: nothing written' >&2; exit 1; }
  store TUNNEL_TOKEN "$v"
  bao kv put -cas=0 kv/fleetbase/uat \
    APP_KEY=@"$d/APP_KEY" \
    MYSQL_ROOT_PASSWORD=@"$d/MYSQL_ROOT_PASSWORD" \
    MYSQL_PASSWORD=@"$d/MYSQL_PASSWORD" \
    SOCKETCLUSTER_AUTH_KEY=@"$d/SOCKETCLUSTER_AUTH_KEY" \
    TUNNEL_TOKEN=@"$d/TUNNEL_TOKEN" \
    registry_pull_password=@"$d/registry_pull_password" \
    console_host=fleet-uat.example.com \
    api_host=fleet-api-uat.example.com
)
bao kv get -format=json kv/fleetbase/uat | python3 -c 'import json,sys; print(*sorted(json.load(sys.stdin)["data"]["data"]), sep="\n")'
```

Expect exactly these names: `APP_KEY`, `MYSQL_PASSWORD`, `MYSQL_ROOT_PASSWORD`, `SOCKETCLUSTER_AUTH_KEY`,
`TUNNEL_TOKEN`, `api_host`, `console_host`, `registry_pull_password`. Then clear the clipboard. If the
write is refused, as in V1, never force it: a running stack depends on its `APP_KEY` and MySQL passwords. See
[Changing secrets](#changing-secrets).

### V4. Zot users

Fleetbase gets two users of its own, limited to `fleetbase-*`. micro-erp's `jenkins-push` and `vm-pull` lose nothing
they need, and their passwords are not reused.

| Zot user | May | Password |
|---|---|---|
| `fleetbase-push` | read, create, update on `fleetbase-*` | `registry_push_password` in `kv/fleetbase/ci` (V1) |
| `fleetbase-pull` | read on `fleetbase-*` | `registry_pull_password` in `kv/fleetbase/uat` (V3) |

**1. The access policy.** The file is `deploy/zot/config.json` of the **micro-erp repository**: change it there with a
pull request. A change made only on the NAS is lost at micro-erp's next install. Add this to
`http.accessControl.repositories`, next to `"**"`:

```json
"fleetbase-*": {
  "policies": [
    { "users": ["fleetbase-push"], "actions": ["read", "create", "update"] },
    { "users": ["fleetbase-pull"], "actions": ["read"] }
  ],
  "defaultPolicy": []
}
```

After the merge, copy micro-erp's `deploy/zot` to `~/zot-src` on the NAS, as step 1 of "Install" in its
`deploy/zot/README.md` says. Do not run its `install.sh` yourself: `zot_install` does, after the checks. NAS, first what
would change:

```sh
for f in config.json:/etc/zot/config.json zot.service:/etc/systemd/system/zot.service; do
  diff "${f#*:}" ~/zot-src/"${f%%:*}"
done
```

Expect only the new block. Anything else is a micro-erp change that is not installed yet: ask its owner first. Then:

```sh
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["http"]["accessControl"]["repositories"]["fleetbase-*"])' ~/zot-src/config.json &&
  zot_install
```

Expect the policy, `config file is valid` and `zot config installed`. After an error or `STOP`, find out why before you go
on: micro-erp's builds and deploys use this registry too. The previous file is kept as
`/etc/zot/config.json.<timestamp>.bak`.

**2. The two users.** NAS:

```sh
zot_users add; echo "exit $?"
cut -d: -f1 /etc/zot/htpasswd
```

Expect `exit 0`, then `jenkins-push`, `vm-pull`, `fleetbase-push`, `fleetbase-pull`. Zot reloads both files by itself.

Step 2 of "Users" in micro-erp's Zot README writes this file again with its own two users only. Whoever runs it must run
`zot_users add` again, or Fleetbase pulls and pushes fail.

**3. Check the logins and the first limit.** NAS. Both users log in, and `fleetbase-push` cannot read a micro-erp image.
`<micro-erp tag>` is the tag of a recent micro-erp build:

```sh
registry_digest "$CI/docker" micro-erp-api:<micro-erp tag>    # a digest: the image exists
(
  set -euo pipefail
  umask 077
  DOCKER_CONFIG="$(mktemp -d /dev/shm/fleetbase-docker.XXXXXX)"
  export DOCKER_CONFIG
  trap 'find "$DOCKER_CONFIG" -type f -exec shred -u {} +; rm -rf "$DOCKER_CONFIG"' EXIT
  bao kv get -field=registry_pull_password kv/fleetbase/uat | docker login "$R" -u fleetbase-pull --password-stdin
  bao kv get -field=registry_push_password kv/fleetbase/ci | docker login "$R" -u fleetbase-push --password-stdin
  chown -R 1000:1000 "$DOCKER_CONFIG"
  if registry_digest "$DOCKER_CONFIG" micro-erp-api:<micro-erp tag>; then echo 'WRONG: not limited'; else echo 'refused, as it must be'; fi
)
curl -sS -o /dev/null -w '%{http_code}\n' "https://$R/v2/fleetbase-api/tags/list"    # 401 without a login
```

Expect a digest, `Login Succeeded` twice, an error that says `unauthorized` or `denied` (401 or 403), then
`refused, as it must be`, then `401`. Any other error, such as a timeout, proves nothing.

If a login fails or the limit does not hold after a minute, Zot did not reload. Run `systemctl restart zot` while no
micro-erp build or deploy runs. The registry is down for a few seconds.

The second limit, `jenkins-push` on a Fleetbase image, needs such an image: V8 checks it.

### V5. OpenBao policy and AppRole

NAS:

```sh
bao policy write fleetbase-vm-uat ~/fleetbase-src/deploy/vm/bao-agent/policy.hcl &&
  bao write auth/approle/role/fleetbase-vm-uat \
    token_policies="fleetbase-vm-uat" \
    token_ttl=1h \
    token_max_ttl=24h \
    secret_id_ttl=0 \
    secret_id_num_uses=0 \
    secret_id_bound_cidrs="<vm-ip>/32" \
    token_bound_cidrs="<vm-ip>/32"
bao read auth/approle/role/fleetbase-vm-uat | grep -E 'secret_id_(ttl|num_uses|bound)|token_(ttl|max_ttl|bound|policies)'
bao policy read fleetbase-vm-uat
```

Expect `token_ttl` 1h, `token_max_ttl` 24h, both bounds `<vm-ip>` (with or without `/32`), the one policy, and in it only `read` on
`kv/data/fleetbase/uat`. The role's IDs are written in V7, straight on the VM. The `fleetbase-ci` role belongs to the
pipeline setup, not to this runbook.

### V6. Bootstrap

**1. Resolve the third-party images**. NAS. Take `<mailpit version>` and `<cloudflared version>` from the
projects' release pages. Never use `latest`:

```sh
for ref in docker.io/library/mysql:8.0-oracle docker.io/library/redis:4-alpine \
  docker.io/axllent/mailpit:<mailpit version> docker.io/cloudflare/cloudflared:<cloudflared version>; do
  digest="$(docker run --rm --network jenkins-agents "$AGENT" skopeo inspect --format '{{.Digest}}' "docker://$ref")"
  echo "$ref -> ${ref%:*}@$digest"
done
```

**2. Set the arguments**. VM admin, with the right-hand side of each line above. Steps 3 to 5 use this one list, so stay in
this session:

```sh
cd ~/fleetbase-src
export BAO_ADDR=https://openbao.example.internal:8200
ARGS=(uat --jenkins-ip <nas-ip> --authorized-key fleetbase-deploy-uat.pub
  --tunnel-id <tunnel id>
  --console-host fleet-uat.example.com
  --api-host fleet-api-uat.example.com
  --socket-host fleet-socket-uat.example.com
  --mysql-image docker.io/library/mysql@sha256:<64 hex>
  --redis-image docker.io/library/redis@sha256:<64 hex>
  --mailpit-image docker.io/axllent/mailpit@sha256:<64 hex>
  --cloudflared-image docker.io/cloudflare/cloudflared@sha256:<64 hex>
  --registry registry.example.internal:5000)
```

`--registry` is the same `<host>:<port>` as `R` in the NAS session. Bootstrap writes it into the agent's registry login
template and into `/etc/fleetbase/image-registry`. Its flag checks live in `deploy/vm/bootstrap-validators.sh`, which
`bootstrap.sh` loads from its own directory: run it from the copied `deploy/` tree, never as a lone file.

**3. Dry run.** VM admin. `sudo` drops `BAO_ADDR`, so it is passed by name:

```sh
sudo BAO_ADDR="$BAO_ADDR" deploy/vm/bootstrap.sh "${ARGS[@]}" --dry-run; echo "exit $?"
getent passwd fleetbase; ls -d /etc/fleetbase /var/lib/fleetbase /usr/local/bin/fleetbase-deploy
```

Expect, in order: the `restrict,from="<nas-ip>",command=...` key line, a `capacity:` line, only `plan:` lines, and
`exit 0`. Read the plan: it must write only Fleetbase paths. On a first install the second line must find nothing: the
dry run wrote nothing. Without `sudo` the dry run also works, but it cannot read the CA. It says so and skips that check.

**4. See it refuse** (first install only). VM admin. Occupy one port, then start the real run, but only when the port is
really taken:

```sh
systemd-socket-activate -l 127.0.0.1:18001 /bin/true & sleep 1
if ss -Hltn 'sport = :18001' | grep -q .; then
  sudo BAO_ADDR="$BAO_ADDR" deploy/vm/bootstrap.sh "${ARGS[@]}"; echo "exit $?"
else
  echo 'STOP: the port is free, bootstrap was not started'
fi
kill $!
getent passwd fleetbase; ls -d /etc/fleetbase /var/lib/fleetbase
```

Expect `bootstrap.sh: port 18001 is in use by uid <your uid>: Fleetbase needs 127.0.0.1:18001`, `exit 2`, and again
nothing created. Do not provoke the other refusals (overlapping id range, a target that belongs to micro-erp) on this
VM: they would need changes to shared or micro-erp files, and the unit tests cover them.

**5. The real run.** VM admin:

```sh
sudo BAO_ADDR="$BAO_ADDR" deploy/vm/bootstrap.sh "${ARGS[@]}"; echo "exit $?"
```

Expect `bootstrap.sh: uat installed. Nothing was enabled or started.` and `exit 0`. Exit 2 means refused, with no
change. Exit 1 names the step that failed: fix the cause and run it again.

**6. Check.** VM root:

```sh
sshd -T -C user=fleetbase,host=x,addr=<nas-ip> | grep -E '^(forcecommand|disableforwarding|permittty|authorizedkeysfile) '
systemctl --user -M fleetbase@.host daemon-reload; echo "exit $?"
fb podman info > /dev/null && echo podman-ok
grep '^fleetbase:' /etc/subuid /etc/subgid
```

Expect `forcecommand /usr/local/bin/fleetbase-deploy`, `disableforwarding yes`, `permittty no`,
`authorizedkeysfile /etc/fleetbase/ssh/authorized_keys`, `exit 0`, `podman-ok`, and one range in each file. Then run the
neighbour check.

### V7. Agent

All of it in VM root.

**1. Write the two IDs** straight into their root-only files. Nothing is printed:

```sh
(
  set -e
  umask 077
  bao read -field=role_id auth/approle/role/fleetbase-vm-uat/role-id > /etc/bao-agent/fleetbase/role_id
  bao write -f -field=secret_id auth/approle/role/fleetbase-vm-uat/secret-id > /etc/bao-agent/fleetbase/secret_id
)
chmod 0600 /etc/bao-agent/fleetbase/role_id /etc/bao-agent/fleetbase/secret_id
stat -c '%U %a %s %n' /etc/bao-agent/fleetbase/role_id /etc/bao-agent/fleetbase/secret_id
```

Expect `root 600`, a size above 0, twice.

**2. Try the sandbox before the agent starts.** Both commands run under the properties of
`bao-agent-fleetbase.service`. The first reaches the stack user's systemd manager, as the hook does. The second only
tests for write access and creates nothing:

```sh
SANDBOX=(-p NoNewPrivileges=yes -p ProtectSystem=strict
  -p ReadWritePaths="/etc/fleetbase/rendered /etc/fleetbase/env /etc/fleetbase/registry"
  -p ProtectHome=read-only -p PrivateTmp=yes -p PrivateDevices=yes
  -p ProtectKernelTunables=yes -p ProtectKernelModules=yes -p ProtectControlGroups=yes
  -p ProtectKernelLogs=yes -p ProtectClock=yes -p RestrictNamespaces=yes -p RestrictSUIDSGID=yes
  -p LockPersonality=yes
  -p RestrictAddressFamilies="AF_INET AF_INET6 AF_UNIX"
  -p CapabilityBoundingSet="CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_SETUID CAP_SETGID"
  -p SystemCallFilter=@system-service)
systemd-run --pty --wait --collect "${SANDBOX[@]}" \
  systemctl --user -M fleetbase@.host is-system-running
systemd-run --pty --wait --collect "${SANDBOX[@]}" /bin/sh -c '
  /usr/bin/test -w /etc/fleetbase/rendered && /usr/bin/test -w /etc/fleetbase/env &&
  /usr/bin/test -w /etc/fleetbase/registry && ! /usr/bin/test -w /etc/fleetbase &&
  ! /usr/bin/test -w /etc/micro-erp && ! /usr/bin/test -w /var/lib/micro-erp &&
  ! /usr/bin/test -w /etc/bao-agent && echo sandbox-ok'; echo "exit $?"
```

Expect `running`, then `sandbox-ok` and `exit 0`. `degraded` is fine too: the manager answered. `Failed to connect`,
`Operation not permitted` or `Access denied` means the sandbox is too tight for this host. No `sandbox-ok` means one of
the paths is writable when it must not be, or the reverse. In either case do not start the agent.
Change the failing property in the repository's unit file and here together, install it with bootstrap, and check again.
Never remove the sandbox.

**3. Start the agent:**

```sh
systemctl enable --now bao-agent-fleetbase
sleep 20
journalctl -u bao-agent-fleetbase -n 40 --no-pager
ls -ld /etc/fleetbase/env /etc/fleetbase/registry
ls -l /etc/fleetbase/env /etc/fleetbase/registry
head -qn1 /etc/fleetbase/env/*.env; cat /etc/fleetbase/registry/kv_version
```

Expect:

- In the journal: a successful login and no `refused:`. `not rendered yet` and `waiting for the next render` are normal
  while the files arrive. So is `not installed yet, skipped` before the first deploy.
- Directories `drwxr-x---` (`env`) and `drwxr-s---` (`registry`). Six files, `-rw-r-----`, all `root fleetbase`.
- `FLEETBASE_KV_VERSION=<n>` four times, then the same `<n>`.

A `refused:` line that names an `EXPECTED_` key means the secret and bootstrap's flags disagree. Fix the wrong one of
the two, never the check.

### V8. First deploy

**1. Download the third-party images** as the stack user. VM root. The first start then has no download in
it: Redis and Mailpit may take only 90 s to start.

```sh
for u in mysql redis mailpit cloudflared; do
  ref="$(sed -n 's/^Image=//p' "/etc/containers/systemd/users/$(id -u fleetbase)/$u.container.d/10-image.conf")"
  fb podman pull --quiet "$ref" || echo "FAILED: $u"
done
```

**2. Build the four images.** NAS. Hand-made tags use build number 0. The pipeline writes the console's build
settings with `ci/console-build-env.sh`, so the block runs it when the commit has it:

```sh
REV="$(cat ~/fleetbase-src/.commit)"; TAG="fleetbase-0-${REV:0:7}"; echo "$TAG"
(
  set -e
  cd ~/fleetbase-src
  LABEL="org.opencontainers.image.revision=$REV"
  if [ -f ci/console-build-env.sh ]; then
    bash ci/console-build-env.sh
  else
    echo 'NOTE: no ci/console-build-env.sh in this commit: this console is good for the stack checks only'
  fi
  docker build --target app-release -f docker/Dockerfile --label "$LABEL" -t "$R/fleetbase-api:$TAG" .
  docker build -f console/Dockerfile --build-arg ENVIRONMENT=production --label "$LABEL" -t "$R/fleetbase-console:$TAG" console
  docker build -f socket/Dockerfile --label "$LABEL" -t "$R/fleetbase-socket:$TAG" socket
  docker build -f deploy/bundle/Dockerfile --build-arg REVISION="$REV" --label "$LABEL" -t "$R/fleetbase-deploy-bundle:$TAG" deploy
); echo "exit $?"
```

Go on only after `exit 0`: a later push could send an older image with the same tag. After the NOTE the checks below still
work, but that console calls the wrong API in a browser, so let nobody use it. When the script exists, start again at
"Copy the reviewed commit".

**3. Push**, and check the second limit of V4 now that a Fleetbase image exists. NAS:

```sh
push_set "$TAG"
registry_digest "$CI/docker" "fleetbase-api:$TAG"; echo "exit $?"
```

Expect the four lines `api`, `console`, `socket`, `bundle`, each with a digest. They stay in
`/root/fleetbase-deploy/<tag>.digests`. The second command uses micro-erp's `jenkins-push`: it must fail with
`unauthorized` or `denied` (401 or 403) and a non-zero exit. A digest there means the policy of V4 is not active: stop.

**4. Deploy.** VM root: `mark`. Then NAS:

```sh
deploy_set "$TAG"; echo "exit $?"
```

The first one initialises MySQL and runs all migrations: give it time, and do not interrupt it. Follow it in VM root with
`journalctl -f -t fleetbase-deploy`. Expect the four digest lines and `exit 0`.

This is also the first time a real `podman export` of the bundle is checked: the unit tests use a fake one. If it exits 4
with `the bundle has an entry that is not a regular file or directory` (or `a hard-linked file`), nothing was restarted.
Do not change the installed script. Run this in VM root and report the lines that do not start with `-` or `d`:
`fb sh -c 'c=$(podman create "$1" /none) && podman export "$c" | tar -tv; podman rm "$c"' sh registry.example.internal:5000/fleetbase-deploy-bundle@<bundle digest>`.

If it exits 8 and the journal says access denied for the MySQL user, stop and report it. Do not widen the grant. If it
exits 5, look at `fleet health` before you try again. There is no version to roll back to yet.

### V9. Checks

In order, because each one starts where the last one ended. Here "VM" means VM root. Each deploy and
rollback ends with the neighbour check.

**First deploy on an empty database.** NAS:

```sh
fleet health; echo "exit $?"                                     # healthy, exit 0
diff <(fleet status) "$OUT/$TAG.digests" && echo 'status matches'
```

VM:

```sh
printf 'SHOW DATABASES;\nSELECT COUNT(*) FROM fleetbase.migrations;\nSELECT COUNT(*) FROM fleetbase_sandbox.migrations;\nSELECT COUNT(*) FROM fleetbase.permissions;\n' |
  mysql_as fleetbase "$(bao kv get -field=MYSQL_PASSWORD kv/fleetbase/uat)"
fb podman ps --format '{{.Names}} {{.Ports}}'
journalctl -t fleetbase-deploy --since "$T0" --no-pager | grep -c 'migrate: '
ss -Hltn | grep -E ':(18000|18001|18002|18025) '
```

Expect `fleetbase` and `fleetbase_sandbox` among the databases and three counts above 0. Expect eight containers: no
`cloudflared` and no `fleetbase-migrate`. Ports appear only as `127.0.0.1:18000`, `18001`, `18002` and `18025`, also in
`ss`. The journal count is above 0.

**A second deploy restarts only the five deployed units, and works with the tunnel down.** NAS, first the test images.
They are the real ones with another label, so each has its own digest. Set `-m` has a failing migration and set `-h` a
console that answers 503. They are never merged or released:

```sh
# test_set <suffix> [<image to change> <Dockerfile line>]
test_set() {
  local n extra
  for n in "${IMAGES[@]}"; do
    extra=''
    if [ "$n" = "${2:-}" ]; then extra="$3"; fi
    printf 'FROM %s/fleetbase-%s:%s\n%s\nLABEL org.opencontainers.image.revision=%s\n' \
      "$R" "$n" "$TAG" "$extra" "$REV-test$1" |
      docker build -q -t "$R/fleetbase-$n:$TAG$1" - || return 1
  done
  push_set "$TAG$1"
}
test_set -b
test_set -m api 'RUN echo "exit 1" > /fleetbase/api/deploy.sh'
test_set -h console 'RUN echo "server { listen 4200; return 503; }" > /etc/nginx/conf.d/default.conf'
```

VM: `mark`. NAS:

```sh
deploy_set "$TAG-b" | diff - "$OUT/$TAG-b.digests"; echo "exit ${PIPESTATUS[0]}"    # exit 0, no difference
fleet health; echo "exit $?"                                                       # healthy, exit 0
diff <(fleet status) "$OUT/$TAG-b.digests" && echo 'status matches'
```

VM:

```sh
restarted
systemctl --user -M fleetbase@.host show -p MainPID cloudflared.service
```

Expect exactly `application`, `queue`, `scheduler`, `console`, `socket`: MySQL, Redis and Mailpit kept running. Expect
`MainPID=0`: the tunnel is down, the deploy and the health check did not mind, and nothing started it.

**Failed migration.** VM: `mark`. NAS:

```sh
deploy_set "$TAG-m"; echo "exit $?"
diff <(fleet status) "$OUT/$TAG-b.digests" && echo 'status matches'
```

Expect `fleetbase-deploy: migration failed (deploy.sh exit 1); nothing was restarted`, `exit 8`, and `status matches`
(still the old version). VM: `restarted` prints nothing.

**Failed health check, then rollback.** The deploy waits 5 minutes or more before it gives up. NAS:

```sh
deploy_set "$TAG-h"; echo "exit $?"              # health check failed; the new version is left in place, exit 5
fleet health; echo "exit $?"                     # unhealthy, exit 1, stderr: unhealthy: console
diff <(fleet status) "$OUT/$TAG-h.digests" && echo 'the new version is in place'
```

Only after `exit 5` and `the new version is in place`. Otherwise the rollback would go back one version too far. NAS:

```sh
fleet rollback | diff - "$OUT/$TAG-b.digests"; echo "exit ${PIPESTATUS[0]}"    # exit 0, no difference
fleet health; echo "exit $?"                     # healthy, exit 0
fleet rollback; echo "exit $?"                   # refused: no previous version, exit 7
```

**Only old Fleetbase images are removed.** Deploy the real build again. NAS:

```sh
deploy_set "$TAG"; echo "exit $?"                # exit 0
cat "$OUT/$TAG.digests" "$OUT/$TAG-b.digests"
```

VM:

```sh
fb podman images --format '{{.Repository}}@{{.Digest}}' | sort -u
fb ls /var/lib/fleetbase/state/bundles
neighbour_same
```

Expect the eight digests of those two sets, none of `-m` or `-h`, and the four third-party images still there. Two
bundle directories. `neighbour_same` also compares micro-erp's images.

**Refused input.** VM: `mark`. NAS:

```sh
D="sha256:$(printf '%064d' 0)"
for c in "$(printf 'a%.0s' $(seq 321))" 'STATUS' 'status;id' 'id' 'status x' "deploy prod $D $D $D $D" \
  "deploy uat $D $D $D" "deploy uat $D $D $D $D $D" "deploy uat $D $D $D sha256:1"; do
  fleet "$c"; echo "exit $?"
done
```

Expect `fleetbase-deploy: refused: invalid command` and `exit 2`, nine times. VM:

```sh
journalctl -t fleetbase-deploy --since "$T0" --no-pager
restarted
```

Expect nine `refused input (<n> bytes)` lines, no `podman` line, and nothing restarted.

**Failures before any restart.** First a pull failure. VM: `mark`. NAS:

```sh
fleet deploy uat "$D" "$D" "$D" "$D"; echo "exit $?"
```

Expect `pull failed for registry.example.internal:5000/fleetbase-api@sha256:0000...` and `exit 4`.

Then three broken files. VM:

```sh
UNITS="/etc/containers/systemd/users/$(id -u fleetbase)"
# break_file <file> <command...>: saves the file, then runs the command on it. restore_file puts it back.
break_file() {
  [ ! -e /root/fleetbase-broken ] || { echo 'STOP: restore_file first'; return 1; }
  cp -p "$1" /root/fleetbase-broken && BROKEN="$1" && shift && "$@" "$BROKEN"
}
restore_file() { mv /root/fleetbase-broken "$BROKEN" && echo "restored $BROKEN"; }
```

For each row: the first column on the VM, `deploy_set "$TAG"; echo "exit $?"` on the NAS, then `restore_file` on the VM,
also when the deploy did not do what you expected. All three must `exit 4`:

| VM | Message |
|---|---|
| `break_file /etc/fleetbase/env/socket.env rm` | `env not rendered: /etc/fleetbase/env/socket.env: missing or not readable` |
| `break_file /etc/fleetbase/registry/kv_version sed -i 's/.*/999999/'` | `env not rendered: /etc/fleetbase/env/api.env: mixed KV versions` |
| `break_file "$UNITS/redis.container" sed -i '$a # drift test'` | `deploy/quadlet/redis.container in the bundle differs from the installed copy: run bootstrap.sh from this commit` |

After all four, `restarted` on the VM prints nothing, and on the NAS
`diff <(fleet status) "$OUT/$TAG.digests"` prints nothing. Then `ls -l /etc/fleetbase/env /etc/fleetbase/registry` must
look as in V7, and `/root/fleetbase-broken` must be gone.

**One deploy at a time.** A normal deploy can end in less than 300 s, so a second one would just wait and then run. To see
it give up, hold the lock by hand. VM:

```sh
fb flock /var/lib/fleetbase/state/deploy.lock sleep 420
```

Within a minute, NAS:

```sh
time deploy_set "$TAG"; echo "exit $?"
```

Expect `another deploy holds the lock`, `exit 3`, and about 5 minutes. Then press Ctrl-C on the VM.

**Wrong keys.** NAS. Both outputs must show `Offering public key` and then `Permission denied (publickey)`. Without the
first line the key was never tried, and the check proves nothing:

```sh
micro_ssh -v fleetbase@<vm-ip> status 2>&1 | grep -E 'Offering public key|Permission denied'
with_key ssh -v -i /key/key "${SSH_OPTS[@]}" microerp@<vm-ip> status 2>&1 | grep -E 'Offering public key|Permission denied'
```

The right key from the wrong address, VM. The key is on `/dev/shm` only while this runs:

```sh
(
  umask 077
  d="$(mktemp -d /dev/shm/fleetbase-ssh.XXXXXX)" || exit 1
  trap 'find "$d" -type f -exec shred -u {} +; rmdir "$d"' EXIT
  trap 'exit 130' HUP INT TERM
  bao kv get -field=deploy_ssh_key_uat kv/fleetbase/ci > "$d/key" || exit 1
  printf '<vm-ip> %s\n' "$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)" > "$d/known_hosts"
  ssh -v -F /dev/null -i "$d/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$d/known_hosts" -o GlobalKnownHostsFile=/dev/null fleetbase@<vm-ip> status 2>&1 |
    grep -E 'Offering public key|Permission denied'
)
ls -d /dev/shm/fleetbase-* 2> /dev/null || echo 'nothing left behind'
```

Expect the same two lines, then `nothing left behind`.

**The key can only run the forced command.** NAS:

```sh
with_key sh -c 'ssh -i /key/key "$@" -N -L 18080:127.0.0.1:18000 fleetbase@<vm-ip> & p=$!
  sleep 5; curl -sS --max-time 5 http://127.0.0.1:18080/health; echo "curl exit $?"; kill "$p"' sh "${SSH_OPTS[@]}"
with_key ssh -i /key/key "${SSH_OPTS[@]}" -o ExitOnForwardFailure=yes -R 9000:127.0.0.1:22 fleetbase@<vm-ip> status; echo "exit $?"
with_key ssh -i /key/key "${SSH_OPTS[@]}" -tt fleetbase@<vm-ip> status; echo "exit $?"
with_key sftp -i /key/key "${SSH_OPTS[@]}" fleetbase@<vm-ip> < /dev/null; echo "exit $?"
```

Expect, in order:

- `-L`: `administratively prohibited` and a curl exit other than 0.
- `-R`: `remote port forwarding failed` and `exit 255`.
- `-tt`: `PTY allocation request failed`. The forced command still runs and prints the status.
- `sftp`: the connection closes with a non-zero exit, and no file listing appears.

**The two stacks cannot read each other.** VM:

```sh
for p in /etc/micro-erp/env /etc/micro-erp/secrets /var/lib/micro-erp; do fb ls "$p"; echo "exit $?"; done
fb cat /etc/micro-erp/env/api.env > /dev/null; echo "exit $?"
for p in /etc/fleetbase/env /etc/fleetbase/registry /var/lib/fleetbase; do (cd / && sudo -u microerp ls "$p"); echo "exit $?"; done
```

Expect `Permission denied` and a non-zero exit, seven times. The output of `cat` and of the forbidden
reads below is discarded, so a hole would not print secrets. Then the AppRoles, each with its own IDs. VM:

```sh
# scope <agent directory> <own secret> <other secret>
scope() (
  BAO_TOKEN="$(bao write -field=token auth/approle/login role_id=@"$1/role_id" secret_id=@"$1/secret_id")" || exit 1
  export BAO_TOKEN
  trap 'bao token revoke -self > /dev/null' EXIT
  bao kv get -field=registry_pull_password "$2" > /dev/null && echo "$2 readable"
  if bao kv get "$3" > /dev/null; then echo "WRONG: $3 is readable"; else echo "$3 refused"; fi
)
scope /etc/bao-agent/fleetbase kv/fleetbase/uat kv/micro-erp/uat
scope /etc/bao-agent/vm kv/micro-erp/uat kv/fleetbase/uat
```

Expect for each: the own secret `readable`, an error with `Code: 403` and `permission denied`, the other one `refused`.

**Bootstrap leaves both stacks alone.** VM root: `mark`. VM admin: V6, step 5 again (if the session was closed, steps 2
and 5). Expect `exit 0` and a `capacity:` line. VM root: `restarted` prints nothing, because nothing changed. Then the
neighbour check.

**End.** NAS: `fleet health` prints `healthy`, and `docker image rm` the local `-b`, `-m` and `-h` images if you
like. Their tags in the registry go away with retention (15 tags per repository). Leave cloudflared off until the cut-over. Let micro-erp's deploys run again.

## Re-running bootstrap

Run it from the commit you are about to deploy whenever `deploy/quadlet/`, `deploy/env/`, `deploy/mysql/` or `deploy/vm/`
changed. A deploy refuses with exit 4 until then. Use V6, steps 2, 3 and 5, in VM admin. Always pass every flag.

It enables and starts nothing. It applies the staged secrets again, which restarts the units of a file that changed. The
rest is by hand, in VM root, only for what changed:

| Changed | Then |
|---|---|
| A template or `agent.hcl` (a new `--registry` changes the registry login template) | `render_now`: the agent reads them only at start. If its journal shows no `apply-fleetbase` line after a minute, the output did not change: run `/usr/local/lib/fleetbase/apply-fleetbase.sh` |
| The console's hosts | `systemctl --user -M fleetbase@.host restart console.service` |
| The unit or image of `mysql`, `redis` or `mailpit` | The same with `restart mysql.service` (or the other). The API is down meanwhile. Download the image first, as in V8 |
| The unit or image of `cloudflared` | The same with `restart cloudflared.service`, only where `/etc/fleetbase/tunnel-enabled` exists |
| A deployed unit | The next deploy restarts it |

To change `console_host` or `api_host`, write the new value to KV first, then run bootstrap with the new flag. In
between, the hook refuses and the stack keeps the old files.

## Changing secrets

All of this is in VM root, with the helpers of [Prepare](#prepare-files-shells-and-helpers), unless it says NAS.

| Value | How |
|---|---|
| `SOCKETCLUSTER_AUTH_KEY` | KV alone, see below |
| `TUNNEL_TOKEN` | Refresh it in the dashboard, then KV alone. It must be a token of the **same** tunnel |
| `registry_pull_password` | KV as below with this key name, then `zot_users add` on the NAS at once. Pulls fail in between, running containers do not care |
| `registry_push_password` (`kv/fleetbase/ci`) | NAS: the parentheses block below with this path and key name, then `zot_users add`. Nothing renders or restarts on the VM |
| `deploy_ssh_key_uat` (`kv/fleetbase/ci`) | NAS: the V1 block without its two password lines and with `bao kv patch kv/fleetbase/ci deploy_ssh_key_uat=@"$d/deploy_uat"`. Then copy the public key and run bootstrap with it |
| `MYSQL_PASSWORD`, `MYSQL_ROOT_PASSWORD` | **Never KV alone**: MySQL keeps the password it has, and the API loses its database. Use the procedure below |
| `APP_KEY` | **Never.** Data encrypted with the old key becomes unreadable |

Always use `bao kv patch`, never `put`: `put` drops the other keys.

### Values that KV alone changes

```sh
OLD="$(kv_version kv/fleetbase/uat)"; mark; echo "version $OLD"
(
  set -euo pipefail
  v="$(openssl rand -hex 32)"
  printf '%s' "$v" | bao kv patch kv/fleetbase/uat SOCKETCLUSTER_AUTH_KEY=-
)
if [ "$(kv_version kv/fleetbase/uat)" = "$((OLD + 1))" ]; then render_now; else echo 'STOP: KV has no new version'; fi
```

For a pasted value, such as the tunnel token, replace the parentheses block:

```sh
(
  set -euo pipefail
  IFS= read -rsp 'Paste the value: ' v; echo
  [[ "$v" =~ ^[A-Za-z0-9+/=_-]+$ ]]
  printf '%s' "$v" | bao kv patch kv/fleetbase/uat TUNNEL_TOKEN=-
)
```

Wait a minute, then check:

```sh
journalctl -u bao-agent-fleetbase --since "$T0" --no-pager | grep -E 'refused:|try-restart .* failed' || echo 'no refusal'
head -qn1 /etc/fleetbase/env/*.env; cat /etc/fleetbase/registry/kv_version
restarted
```

Expect `no refusal`, the version `OLD + 1` five times, and `application`, `queue`, `scheduler`, `socket` (and
`cloudflared` when it runs). On the NAS, `fleet health` prints `healthy`. Do not deploy before that. A restart can take
minutes, so look again before you act. If a unit is still missing from `restarted`, it runs with the old value: see the
row "missing from `restarted`" in [Troubleshooting](#troubleshooting).

### MySQL passwords

MySQL first, then KV. MySQL 8.0 keeps the old password valid next to the new one until it is discarded, so the API never
loses its connection and a failure halfway breaks nothing.

```sh
# rotate_mysql <KV key> <login name> <account>...
rotate_mysql() (
  set -euo pipefail
  key="$1"; login="$2"; shift 2
  root="$(bao kv get -field=MYSQL_ROOT_PASSWORD kv/fleetbase/uat)"
  old="$(bao kv get -field="$key" kv/fleetbase/uat)"
  new="$(openssl rand -hex 24)"
  [[ "$old" =~ ^[0-9a-f]{48}$ && "$new" =~ ^[0-9a-f]{48}$ ]]
  for account in "$@"; do
    printf "ALTER USER %s IDENTIFIED BY '%s';\nALTER USER %s IDENTIFIED BY '%s' RETAIN CURRENT PASSWORD;\n" \
      "$account" "$old" "$account" "$new"
  done | mysql_as root "$root"
  printf 'SELECT 1;\n' | mysql_as "$login" "$new"
  printf '%s' "$new" | bao kv patch kv/fleetbase/uat "$key=-"
)
```

**1.** Record the start, then run **one** of the two rotations:

```sh
OLD="$(kv_version kv/fleetbase/uat)"; mark; echo "version $OLD"
```

```sh
rotate_mysql MYSQL_PASSWORD fleetbase "'fleetbase'@'%'"; echo "exit $?"
```

```sh
rotate_mysql MYSQL_ROOT_PASSWORD root "'root'@'localhost'" "'root'@'%'"; echo "exit $?"
```

Expect `1`, the new KV version and `exit 0`. On any other exit KV still holds the old password, which still works: fix the
cause and run the same line again. It starts from the value in KV, so a repeat is safe.

**2.** `render_now`, then the three checks and `fleet health` of the section above. Go on only when all pass.

**3.** Discard the old password, only after step 2 passed: a unit that still uses it loses its database. For
`MYSQL_PASSWORD`:

```sh
printf "ALTER USER 'fleetbase'@'%%' DISCARD OLD PASSWORD;\n" |
  mysql_as root "$(bao kv get -field=MYSQL_ROOT_PASSWORD kv/fleetbase/uat)"; echo "exit $?"
printf 'SELECT 1;\n' | mysql_as fleetbase "$(bao kv get -version="$OLD" -field=MYSQL_PASSWORD kv/fleetbase/uat)"
```

For `MYSQL_ROOT_PASSWORD`:

```sh
printf "ALTER USER 'root'@'localhost' DISCARD OLD PASSWORD;\nALTER USER 'root'@'%%' DISCARD OLD PASSWORD;\n" |
  mysql_as root "$(bao kv get -field=MYSQL_ROOT_PASSWORD kv/fleetbase/uat)"; echo "exit $?"
printf 'SELECT 1;\n' | mysql_as root "$(bao kv get -version="$OLD" -field=MYSQL_ROOT_PASSWORD kv/fleetbase/uat)"
```

Expect `exit 0`, then `ERROR 1045 ... Access denied`: the old password is dead. Run `fleet health` once more.

## Removal

This deletes the Fleetbase database, uploads and extensions for good. Stop the pipeline's Fleetbase job first, if there is
one. Use NAS and VM root with their helpers. "VM" below means VM root.

**1. Record micro-erp**, then take Fleetbase down. VM:

```sh
neighbour > /root/fleetbase-neighbour.before
FB_UID="$(id -u fleetbase)"; echo "$FB_UID"
rm -f /etc/ssh/sshd_config.d/50-fleetbase.conf
sshd -t && systemctl reload ssh
systemctl disable --now bao-agent-fleetbase
rm -f /etc/fleetbase/tunnel-enabled
systemctl --user -M fleetbase@.host stop cloudflared.service application.service queue.service scheduler.service \
  console.service socket.service mailpit.service redis.service mysql.service \
  fleetbase-network.service mysql-data-volume.service api-extensions-volume.service storage-app-volume.service
fb podman ps
```

Expect a uid, and no container at the end. `not loaded` for a unit that never ran is fine.

**2. Remove the user.** VM:

```sh
loginctl disable-linger fleetbase
loginctl terminate-user fleetbase
sleep 5; pgrep -u "$FB_UID" -a
```

`pgrep` must print nothing. If something is left, look at it, then `pkill -KILL -u "$FB_UID"`. Then:

```sh
userdel fleetbase && sed -i '/^fleetbase:/d' /etc/subuid /etc/subgid
getent passwd fleetbase; grep '^fleetbase:' /etc/subuid /etc/subgid
```

The last line must print nothing.

**3. Remove the files.** VM. The check in front stops an empty or wrong uid, a user that still exists and a running agent:

```sh
if [[ "$FB_UID" =~ ^[1-9][0-9]*$ ]] && [ "$FB_UID" != "$(id -u microerp)" ] &&
  ! getent passwd fleetbase > /dev/null && ! systemctl is-active --quiet bao-agent-fleetbase; then
  rm -rf --one-file-system "/etc/containers/systemd/users/$FB_UID"
  rm -rf --one-file-system /etc/fleetbase /etc/bao-agent/fleetbase /usr/local/lib/fleetbase /var/lib/fleetbase
  rm -f /usr/local/bin/fleetbase-deploy /etc/systemd/system/bao-agent-fleetbase.service
  systemctl daemon-reload
else
  echo 'STOP: step 1 or 2 is not complete, nothing was removed'
fi
ls -d /etc/fleetbase /etc/bao-agent/fleetbase /usr/local/lib/fleetbase /var/lib/fleetbase /usr/local/bin/fleetbase-deploy
ls /etc/containers/systemd/users/ /etc/bao-agent/openbao-ca.pem /etc/containers/registries.conf.d/50-micro-erp.conf
```

The first `ls` must find nothing. The second must show micro-erp's unit directory and the two shared files.

**4. Revoke the credentials.** NAS. `metadata delete` removes every version:

```sh
bao delete auth/approle/role/fleetbase-vm-uat
bao policy delete fleetbase-vm-uat
bao kv metadata delete kv/fleetbase/uat
bao delete auth/approle/role/fleetbase-ci
bao policy delete fleetbase-ci
bao kv metadata delete kv/fleetbase/ci
```

The `fleetbase-ci` lines matter only when the pipeline was set up. Without its policy, a token that is still alive reads
nothing.

**5. Zot.** Remove the `"fleetbase-*"` block from micro-erp's `deploy/zot/config.json` with a pull request, then copy
it to `~/zot-src` and look at the `diff`, as in V4, step 1. NAS:

```sh
if grep -q 'fleetbase-' ~/zot-src/config.json; then echo 'STOP: the block is still there'; else zot_install; fi
```

After `zot config installed`, the two users. NAS:

```sh
zot_users remove; echo "exit $?"
cut -d: -f1 /etc/zot/htpasswd                      # jenkins-push, vm-pull
```

No Zot user may delete images, so their space is freed on disk. **This stops the registry that micro-erp uses too, and
deletes from its data directory.** Do it only while no micro-erp build or deploy runs, and check the four names. NAS:

```sh
systemctl stop zot &&
  rm -rf /srv/zot/data/fleetbase-api /srv/zot/data/fleetbase-console /srv/zot/data/fleetbase-socket /srv/zot/data/fleetbase-deploy-bundle &&
  systemctl start zot
systemctl is-active zot
```

Expect `active`. If not, nothing else matters: run `systemctl start zot` and read `journalctl -u zot -n 50`.

**6. Cloudflare.** Delete the public hostnames and DNS records of the tunnel, if any, then the tunnel `fleetbase-uat`.

**7. Prove micro-erp is fine** with the neighbour check. Only then clean up: on the NAS
`rm -rf /root/fleetbase-src /root/fleetbase-deploy`, on the VM
`rm -rf /home/admin/fleetbase-src /root/fleetbase-neighbour.before`. Run `unset BAO_TOKEN` in both.

## Troubleshooting

Start with `journalctl -t fleetbase-deploy -n 50 --no-pager` on the VM for a deploy, and
`journalctl -u bao-agent-fleetbase -n 50 --no-pager` for secrets.

| Symptom | Cause and fix |
|---|---|
| `Permission denied (publickey)` with the right key | Wrong source address, or another key is installed. `cat /etc/fleetbase/ssh/authorized_keys`, then bootstrap with the right `.pub` |
| `Host key verification failed` | The pinned line is missing or the VM's key changed. Compare on the console as in Prepare, step 3 |
| Exit 3 | Another deploy runs: `pgrep -af fleetbase-deploy` |
| Exit 4, `env not rendered: <file>: <reason>` | The agent has not rendered, or its hook refused: read its journal. `mixed KV versions` right after a KV change: wait for the render. It stays: run `/usr/local/lib/fleetbase/apply-fleetbase.sh` in VM root. If that says `waiting for the next render`, the staged files are mixed too: `render_now` |
| Exit 4, `less than 10 GiB free` | Free space on the VM. Only a healthy deploy prunes old images |
| Exit 4, `pull failed for <ref>` | Podman's error is in the journal (`podman pull:`). `unauthorized`: V4, step 2 |
| Exit 4, `revision labels differ` | The four images come from different commits. Build them again as one set |
| Exit 4, `differs from the installed copy` | Run bootstrap from the commit that built the bundle |
| Exit 4, `would override the installed units` | Someone put a unit file in the stack user's own directories. Find out who, then remove it as `fleetbase` |
| Exit 4, `dependencies did not start: <units>` | `journalctl _UID=$(id -u fleetbase) -n 100 --no-pager`. Often a slow download: download the images as in V8, step 1, then deploy again |
| Exit 4, `previous image <ref> is gone` | It is no longer in the registry. Deploy a newer set instead |
| Exit 5 | `fleet health` names the failed probes. `rollback`, or fix and deploy again |
| Exit 8 | `journalctl -t fleetbase-deploy --no-pager \| grep migrate:`. Fix forward. The migration container is always removed, but what it already changed stays |
| The console calls `localhost:8000` | Its image was built without `ci/console-build-env.sh`. Build and deploy again with it |
| `fb` or `podman`: `cannot chdir` | It ran from a directory the stack user cannot enter. Use the `fb` helper |
| Agent: `refused: <KEY> in <file> does not match EXPECTED_...` | KV and bootstrap's flags disagree on a host or the tunnel. Nothing was promoted. Fix the wrong one |
| Agent: `a line that is not KEY=value`, `carriage return` or `duplicate` | A value in KV holds a newline. Write it again with `printf '%s'` |
| Agent: `try-restart <unit> failed` | `systemctl --user -M fleetbase@.host restart <unit>`, then read its journal |
| After a secret change, a unit is missing from `restarted` | The hook was stopped after it promoted the files and before it restarted every unit. The next run finds the files equal and restarts nothing. For each missing unit that should run: `systemctl --user -M fleetbase@.host restart <unit>`, then `restarted` again |
| Agent: `source address unauthorized` | OpenBao sees another address than `<vm-ip>`. Check the bounds of V5 |
| Agent: `x509` error | Do not disable verification. The CA file is micro-erp's: compare it with the one on the NAS |
| Bootstrap exit 2, `port <p> is in use` | `ss -ltnpe \| grep <p>` names the process. It is not Fleetbase's: ask its owner |
| Bootstrap exit 2, anything else | The message names the path or range. Nothing was changed. Never fix it by changing micro-erp's files |
| Bootstrap exit 1, `apply-fleetbase.sh refused the staged render` | Everything else is installed. `render_now`, then bootstrap again |

## To confirm on the real hosts

These facts are not in this repository. Confirm each one the first time you reach it, then correct this file:

- The OpenBao address, written here as `https://openbao.example.internal:8200`. micro-erp plans to move it to an address
  that needs no `BAO_CACERT`.
- The registry address, written here as `registry.example.internal:5000`: `R` on the NAS and bootstrap's `--registry`
  must name the same one.
- The path of micro-erp's checkout on the NAS, and that its `ci/known_hosts` still has the line of this VM.
- Whether an agent restart without a KV change runs the hook: note the time, `render_now`, wait a minute, and look for
  `apply-fleetbase` or `exec` lines in `journalctl -u bao-agent-fleetbase --since <time>`. This file assumes it does not.
- That the MySQL image has both accounts `root@localhost` and `root@%`:
  `printf "SELECT user, host FROM mysql.user;\n" | mysql_as root "$(bao kv get -field=MYSQL_ROOT_PASSWORD kv/fleetbase/uat)"`.
- That the permissions table is called `permissions` (V9, first check).
- The arguments of `ci/console-build-env.sh`, once it exists: the runbook runs it with none, from the top of the tree.
