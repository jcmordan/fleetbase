# Fleetbase on a VM: forced deploy command, bootstrap, units and agent

These files run Fleetbase as a rootless Podman stack on a single Linux VM (Debian 13, Podman 5.0 or newer), next to
other stacks that it never touches. Deploys come through one forced SSH command that accepts image digests and nothing
else. Secrets come from OpenBao through a Bao Agent. Nothing here enables or starts anything by itself.

Values in `<angle brackets>` are placeholders. Every `example.com` and `example.internal` name stands for your own, and
every digest shown is fake.

| Piece | File | What it does |
|---|---|---|
| Bootstrap | `bootstrap.sh`, `bootstrap-validators.sh` | Installs the stack user, its files, units, forced command and agent. Run as root, once and after every change to `deploy/` |
| Forced command | `fleetbase-deploy` | The only thing the deploy key can run: `deploy`, `status`, `health`, `rollback` |
| sshd drop-in | `sshd-fleetbase.conf` | `Match User fleetbase`: root-owned key file, forced command, no forwarding, no TTY |
| Units | `../quadlet/` | 13 Quadlet files: network, three volumes, nine containers |
| Agent | `bao-agent/` | A Bao Agent of its own, its templates and the hook that promotes what it renders |

## Stack user

`fleetbase` owns the rootless stack and is the only target of the forced command. Home `/var/lib/fleetbase` (root-owned,
not writable by the user), shell `/bin/sh` (sshd runs the forced command through it), password locked, no sudo,
lingering, its own range of 65536 subordinate ids.

## Paths

| Path | Content | Owner, mode | Written by |
|---|---|---|---|
| `/usr/local/bin/fleetbase-deploy` | The forced command | root, 0755 | bootstrap |
| `/usr/local/lib/fleetbase/apply-fleetbase.sh` | Agent hook: checks, promotes and try-restarts | root, 0700 | bootstrap |
| `/etc/ssh/sshd_config.d/50-fleetbase.conf` | The sshd drop-in | root, 0644 | bootstrap |
| `/etc/fleetbase/environment` | `uat`: a deploy for anything else is refused | root, 0644 | bootstrap |
| `/etc/fleetbase/image-registry` | `<host>:<port>` of `--registry`, where the four Fleetbase images are pulled from. Missing or malformed, every verb is refused | root, 0644 | bootstrap |
| `/etc/fleetbase/expected.env` | `EXPECTED_TUNNEL_ID`, `EXPECTED_CONSOLE_HOST`, `EXPECTED_API_HOST`, `EXPECTED_SOCKET_HOST`: what the rendered secrets must match | root, 0644 | bootstrap |
| `/etc/fleetbase/ssh/authorized_keys` | `restrict,from="<ci-host-ip>",command="/usr/local/bin/fleetbase-deploy" ssh-ed25519 <key> fleetbase-deploy-uat` | root, 0644 | bootstrap |
| `/etc/fleetbase/api-common.env` | Non-secret API settings. Must equal the copy in the bundle | root, 0644 | bootstrap |
| `/etc/fleetbase/mysql-initdb.d/10-fleetbase-sandbox.sql` | Creates the sandbox database and grants the app user on it. Must equal the copy in the bundle | root, 0644 | bootstrap |
| `/etc/fleetbase/mysql-initdb.d/20-fleetbase-storefront.sql` | The same for the Storefront database | root, 0644 | bootstrap |
| `/etc/fleetbase/console/fleetbase.config.json` | API and socket hosts the console reads at run time | root, 0644 | bootstrap |
| `/etc/fleetbase/rendered/` | Staged renders. The stack never reads them | root, 0700 | agent |
| `/etc/fleetbase/env/` | `api.env`, `mysql.env`, `socket.env`, `cloudflared.env`. Line 1 of each is `FLEETBASE_KV_VERSION=<n>` | dir `root:fleetbase` 0750, files `root:fleetbase` 0640 | agent hook |
| `/etc/fleetbase/registry/` | `auth.json` (pull credential) and `kv_version`, written last | dir `root:fleetbase` 2750, files `root:fleetbase` 0640 | agent hook |
| `/etc/fleetbase/tunnel-enabled` | Empty marker. Without it cloudflared does not start | root, 0644 | a person |
| `/etc/containers/systemd/users/<uid>/` | The 13 Quadlet files, and the image pins `<unit>.container.d/10-image.conf` of `mysql`, `redis`, `mailpit`, `cloudflared` | root, 0644 | bootstrap |
| the same, pins of `application`, `queue`, `scheduler`, `console`, `socket` | Image pins of the deployed units, previous one kept as `10-image.conf.prev` | `fleetbase` (dir 0755) | `fleetbase-deploy` |
| `/etc/bao-agent/fleetbase/` | `agent.hcl`, `policy.hcl`, templates, `role_id`, `secret_id` | root, dir 0700, files 0600 | bootstrap; the two ids by a person |
| `/etc/systemd/system/bao-agent-fleetbase.service` | The agent (system unit). Runtime files in `/run/bao-agent-fleetbase/` | root, 0644 | bootstrap |
| `/var/lib/fleetbase/state/` | `bundles/<64 hex>/`, links `current` and `previous`, `deploy.lock` | `fleetbase` 0750 | `fleetbase-deploy` |

Bootstrap only checks, and never writes, two shared files that the host must already have: a registries drop-in in
`/etc/containers/registries.conf.d/` and the OpenBao CA `/etc/bao-agent/openbao-ca.pem`.

## Units and ports

- Network `fleetbase`. Volumes `fleetbase-mysql-data`, `fleetbase-api-extensions`, `fleetbase-storage-app` (uploads).
  No script ever removes a volume.
- Containers `mysql`, `redis`, `mailpit`, `application`, `queue`, `scheduler`, `console`, `socket`, `cloudflared`.
  `application`, `queue` and `scheduler` run the same API image.
- The five deployed units have no image, so no service, until the first deploy. That deploy also starts MySQL, Redis
  and Mailpit.
- Build the console image with `--build-arg ENVIRONMENT=production --build-arg DISABLE_RUNTIME_CONFIG=false`. Without
  the second argument it ignores the mounted `fleetbase.config.json` and calls the API host it was built with. No host
  is needed at build time, so one image serves any installation. Browsers cache the file's values for up to an hour.
- Published on `127.0.0.1` only: API `18000`, console `18001`, socket `18002`, Mailpit UI `18025`. MySQL, Redis and the
  socket's internal port `8001` are never published.

## Bao Agent

`bao-agent-fleetbase` reads one KV v2 secret (the path is in `bao-agent/policy.hcl`) and stages five files. Its hook
promotes them only when all five carry the same KV version and their tunnel ID and hosts match `expected.env`. A refused
render leaves the last good files in place. The hook then try-restarts the units of each changed file: it never starts
a stopped unit.

| File | Units try-restarted |
|---|---|
| `api.env` | `application`, `queue`, `scheduler` |
| `socket.env` | `socket` |
| `cloudflared.env` | `cloudflared` |
| `mysql.env`, `auth.json` | none |

The version stamp is part of each file, so any new version of the secret restarts `application`, `queue`, `scheduler`
and `socket`, and `cloudflared` when it runs.

## The forced command

`fleetbase-deploy` reads only `$SSH_ORIGINAL_COMMAND`: at most 320 bytes of `[a-z0-9: ]`, never argv.

| Verb | What it does |
|---|---|
| `deploy uat <api> <console> <socket> <bundle>` | Four `sha256:<64 hex>` digests, in that order. Checks, pulls, migrates, switches, restarts the five deployed units, waits until healthy, prunes. Prints the four digests |
| `status` | Prints the digests that run now: one line each for `api`, `console`, `socket`, `bundle`, or `<name> not-running` |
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
| 7 | `rollback` with no previous version |
| 8 | The migration failed or timed out (1800 s). Nothing was restarted, and a partly applied migration is not reverted |

No verb stops or restarts `cloudflared`, `mysql` or `redis`. A deploy only runs `start` on MySQL, Redis and Mailpit,
which does nothing when they run.

## Bootstrap

```sh
sudo BAO_ADDR=https://openbao.example.internal:8200 deploy/vm/bootstrap.sh uat \
  --jenkins-ip <ci-host-ip> --authorized-key fleetbase-deploy-uat.pub --tunnel-id <tunnel uuid> \
  --console-host fleet-uat.example.com --api-host fleet-api-uat.example.com --socket-host fleet-socket-uat.example.com \
  --mysql-image docker.io/library/mysql@sha256:<64 hex> --redis-image docker.io/library/redis@sha256:<64 hex> \
  --mailpit-image docker.io/axllent/mailpit@sha256:<64 hex> --cloudflared-image docker.io/cloudflare/cloudflared@sha256:<64 hex> \
  --registry registry.example.internal:5000 [--dry-run]
```

| Flag | Value |
|---|---|
| `uat` | The environment. Anything else is refused |
| `--jenkins-ip` | IPv4 of the CI host: the only address the deploy key is accepted from (`from=` in `authorized_keys`) |
| `--authorized-key` | A file with one line `ssh-ed25519 <key> fleetbase-deploy-uat`, no options. Refused when another stack on the host already authorizes that key |
| `--tunnel-id` | UUID of the Cloudflare tunnel. Not secret |
| `--console-host`, `--api-host`, `--socket-host` | Public host names. The agent hook refuses secrets that name other hosts |
| `--mysql-image`, `--redis-image`, `--mailpit-image`, `--cloudflared-image` | Third-party images, pinned by digest |
| `--registry` | `<host>:<port>` of the registry of the four Fleetbase images |
| `--dry-run` | Prints the `authorized_keys` line, a `capacity:` line and the `plan:` lines. Writes nothing. Works as any user |

Run it from a `git archive` of the commit you deploy, never as a lone file: it loads `bootstrap-validators.sh` from its
own directory. `sudo` drops `BAO_ADDR`, so pass it on the command line.

| Exit | Meaning |
|---|---|
| 0 | Installed. Nothing was enabled or started |
| 1 | A step failed after the checks. The message names it: fix the cause and run it again |
| 2 | Refused before anything was written, also on a dry run: a wrong flag, a Fleetbase loopback port used by another user, an overlapping subordinate id range, a target path that belongs to another stack, a missing shared file, or too little capacity on a first install (6 GiB `MemAvailable`, 40 GiB free) |

It is safe to re-run, and needed whenever `deploy/quadlet/`, `deploy/env/`, `deploy/mysql/` or `deploy/vm/` changed:
a deploy refuses with exit 4 until then. It never touches `role_id` or `secret_id` and never creates the tunnel
marker. When the agent has staged renders it runs the hook once more, which try-restarts the units of any file it
promotes. The agent reads `agent.hcl` and its templates only at start: restart it after a run that changed them.

### First deploy failed after MySQL initialised

The API connects as `fleetbase`, not as root, so every database it uses besides `fleetbase` must be created and
granted by `deploy/mysql/initdb.d`. MySQL runs those files only when it starts on an empty data volume. A volume
initialised with an older set keeps the old grants: the deploy exits 8 with `1044 Access denied for user
'fleetbase'@'%' to database '<name>'` from `mysql:createdb`, and nothing is restarted. Bootstrap from the new commit
first (a deploy refuses with exit 4 until then), then see what the volume holds. As root on the VM:

```sh
fb() (cd / && sudo -u fleetbase XDG_RUNTIME_DIR="/run/user/$(id -u fleetbase)" "$@")
sql() { fb podman exec -i mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N'; }
echo "SELECT table_schema, COUNT(*) FROM information_schema.tables WHERE table_schema LIKE 'fleetbase%' GROUP BY table_schema;" | sql
```

- **No line for `fleetbase`**: the volume holds no data, so recreating it is safe. MySQL then runs the new files on its
  next start, which the next deploy does:
  `fb systemctl --user stop mysql.service mysql-data-volume.service && fb podman volume rm fleetbase-mysql-data`.
- **Any line for `fleetbase`**: never remove the volume. Apply each new init file once, as root of MySQL, for example
  `sql < /etc/fleetbase/mysql-initdb.d/20-fleetbase-storefront.sql`. The files are idempotent.

Then deploy again.

## Tests

Node built-ins only, with fakes on `PATH`, no root and no Podman:

```sh
node --test --test-timeout=120000 'deploy/**/*.test.mjs'
shellcheck -x deploy/vm/fleetbase-deploy deploy/vm/bootstrap.sh deploy/vm/bootstrap-validators.sh deploy/vm/bao-agent/apply-fleetbase.sh
```

`tests/readme.test.mjs` also fails when any file under `deploy/` names a real address or an internal host.
