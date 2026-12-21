// A harness for the tests of deploy/vm/bootstrap.sh. The script runs for real against a temp
// INSTALL_ROOT, from a copy of the repository's deploy/ directory, with fake useradd, usermod, loginctl,
// chown, runuser, setsid, sshd, systemctl, podman and the Quadlet generator on PATH (every action is one
// line in $FAKE_LOG), and fake lookups for getent, id, realpath -m, stat -c %U, ss and df (not logged:
// see deploy/vm/tests/fakes/bootstrap). Not a test file. Built-ins only, plus bash.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { FAKES, REPO_ROOT, RUN_TIMEOUT_MS, assertNotRoot, installStub, logStub, makeTmp, put, readLines, tree, treeState } from './test-helpers.mjs'

export const BLOB = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString('base64')
export const OTHER_BLOB = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 9)]).toString('base64')
export const KEY_LINE = `ssh-ed25519 ${BLOB} fleetbase-deploy-uat`
export const TUNNEL = '0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0'
export const HOSTS = { console: 'fleet-uat.example.com', api: 'fleet-api-uat.example.com', socket: 'fleet-socket-uat.example.com' }
export const IMAGES = {
  mysql: `docker.io/library/mysql@sha256:${'1'.repeat(64)}`,
  redis: `docker.io/library/redis@sha256:${'2'.repeat(64)}`,
  mailpit: `docker.io/axllent/mailpit@sha256:${'3'.repeat(64)}`,
  cloudflared: `docker.io/cloudflare/cloudflared@sha256:${'4'.repeat(64)}`,
}
export const CERT = '-----BEGIN CERTIFICATE-----\nMIIBsample\n-----END CERTIFICATE-----\n'
export const BAO_ADDR = 'https://bao.example.test:8200'
// The CI host, the only address the deploy key is accepted from (a documentation address, RFC 5737).
export const JENKINS_IP = '192.0.2.10'
export const REGISTRY = 'registry.example.internal:5000'
export const FLEETBASE_UID = '1001'
export const MICROERP_UID = '1002'
export const GOOD_MEM_KB = 8 * 1024 * 1024

const FAKE_SSHD = `#!/usr/bin/env bash
printf 'sshd %s\\n' "$*" >> "$FAKE_LOG"
exit "\${FAKE_SSHD_RC:-0}"
`
const FAKE_GENERATOR = `#!/usr/bin/env bash
printf 'generator %s dirs=%s files=%s\\n' "$*" "$QUADLET_UNIT_DIRS" "$(ls -1 "$QUADLET_UNIT_DIRS" | tr '\\n' ' ')" >> "$FAKE_LOG"
exit "\${FAKE_GENERATOR_RC:-0}"
`
// Reached through `setsid -w runuser ... env -i ... podman info`, so it sees none of the test's variables.
const fakePodman = logPath => `#!/bin/bash
printf 'podman %s XDG_RUNTIME_DIR=%s HOME=%s\\n' "$*" "\${XDG_RUNTIME_DIR:-}" "\${HOME:-}" >> '${logPath}'
exit 0
`
const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
printf 'systemctl %s\\n' "$*" >> "$FAKE_LOG"
case "$*" in
  "is-enabled --quiet bao-agent-fleetbase") [ "\${FAKE_AGENT_ENABLED:-}" = 1 ]; exit ;;
esac
exit 0
`
const FAKE_APPLY = `#!/usr/bin/env bash
printf 'apply-fleetbase config=%s user=%s\\n' "\${FLEETBASE_CONFIG_DIR:-}" "\${FLEETBASE_USER:-}" >> "$FAKE_LOG"
exit "\${FAKE_APPLY_RC:-0}"
`

export const withFlag = (args, flag, value) => {
  const at = args.indexOf(flag)
  assert.ok(at > 0, flag)
  const copy = args.slice()
  if (value === null) copy.splice(at, 2)
  else copy[at + 1] = value
  return copy
}

export function createBootstrap() {
  assertNotRoot()
  const tmp = makeTmp('fleetbase-bootstrap-')
  const src = join(tmp, 'src')
  const root = join(tmp, 'root')
  const log = join(tmp, 'calls.log')
  const work = join(tmp, 'work')
  const bin = join(tmp, 'bin')
  const b = { tmp, src, root, log, work, bin }

  b.at = (...parts) => join(root, ...parts)
  b.calls = () => readLines(log)
  b.lookups = () => (existsSync(`${log}.lookups`) ? readLines(`${log}.lookups`) : [])
  b.cleanup = () => rmSync(tmp, { recursive: true, force: true })
  b.script = join(src, 'deploy', 'vm', 'bootstrap.sh')
  // The repository file bootstrap was given, as installed into the temp checkout.
  b.source = (...parts) => join(src, 'deploy', ...parts)

  mkdirSync(bin)
  mkdirSync(work)
  writeFileSync(log, '')
  const tests = join(REPO_ROOT, 'deploy', 'vm', 'tests')
  assert.ok(existsSync(join(REPO_ROOT, 'deploy', 'vm')), 'deploy/vm exists')
  cpSync(join(REPO_ROOT, 'deploy'), join(src, 'deploy'), { recursive: true, filter: from => from !== tests })
  for (const name of ['useradd', 'usermod', 'loginctl', 'chown', 'flock']) installStub(bin, name, logStub(name))
  // chmod logs, then does the real thing. Called through the runuser stub it does not log again: the
  // `runuser` line already names it, and a plain `chmod` line means root ran it.
  installStub(bin, 'chmod', `#!/usr/bin/env bash\nif [ -z "\${FAKE_VIA_RUNUSER:-}" ]; then printf 'chmod %s\\n' "$*" >> "$FAKE_LOG"; fi\nexec /bin/chmod "$@"\n`)
  // runuser -u <user> -- <command...>: logs the call, then runs the command. Fails unless called from /.
  installStub(
    bin,
    'runuser',
    `#!/usr/bin/env bash\nprintf 'runuser %s\\n' "$*" >> "$FAKE_LOG"\n[ "$1" = "-u" ] && [ "$3" = "--" ] || exit 64\n[ "$PWD" = / ] || { echo "cannot chdir to $PWD: Permission denied" >&2; exit 1; }\nshift 3\nFAKE_VIA_RUNUSER=1 exec "$@"\n`,
  )
  installStub(bin, 'setsid', `#!/usr/bin/env bash\nprintf 'setsid %s\\n' "$*" >> "$FAKE_LOG"\n[ "$1" = "-w" ] || exit 64\nshift\nexec "$@"\n`)
  installStub(bin, 'systemctl', FAKE_SYSTEMCTL)
  installStub(bin, 'sshd', FAKE_SSHD)
  installStub(bin, 'generator', FAKE_GENERATOR)
  installStub(bin, 'podman', fakePodman(log))
  if (existsSync(b.source('vm', 'bao-agent'))) installStub(join(src, 'deploy', 'vm', 'bao-agent'), 'apply-fleetbase.sh', FAKE_APPLY)

  put(join(work, 'deploy_uat.pub'), `${KEY_LINE}\n`)
  put(join(work, 'openbao-ca.pem'), CERT)
  put(join(work, 'meminfo'), `MemTotal:       16000000 kB\nMemFree:           10000 kB\nMemAvailable:   ${GOOD_MEM_KB} kB\n`)
  b.keyFile = join(work, 'deploy_uat.pub')

  // What micro-erp already left on the host: its registries drop-in, the OpenBao CA, its own files.
  b.seedHost = () => {
    put(b.at('etc/containers/registries.conf.d/50-micro-erp.conf'), 'unqualified-search-registries = []\n')
    put(b.at('etc/bao-agent/openbao-ca.pem'), CERT)
    put(b.at('etc/micro-erp/environment'), 'uat\n')
    put(b.at('etc/micro-erp/ssh/authorized_keys'), `restrict,from="192.0.2.10",command="/usr/local/bin/micro-erp-deploy" ssh-ed25519 ${OTHER_BLOB} micro-erp-deploy-uat\n`)
    put(b.at('var/lib/micro-erp/state/current'), 'x\n')
    put(b.at('etc/subuid'), 'deploy:100000:65536\nmicroerp:165536:65536\n')
    put(b.at('etc/subgid'), 'deploy:100000:65536\nmicroerp:165536:65536\n')
  }
  b.seedHost()

  b.args = (extra = []) => [
    'uat',
    '--jenkins-ip',
    JENKINS_IP,
    '--authorized-key',
    b.keyFile,
    '--tunnel-id',
    TUNNEL,
    '--console-host',
    HOSTS.console,
    '--api-host',
    HOSTS.api,
    '--socket-host',
    HOSTS.socket,
    '--mysql-image',
    IMAGES.mysql,
    '--redis-image',
    IMAGES.redis,
    '--mailpit-image',
    IMAGES.mailpit,
    '--cloudflared-image',
    IMAGES.cloudflared,
    '--registry',
    REGISTRY,
    ...extra,
  ]

  // Every run gets a temp INSTALL_ROOT (never the real /etc or /var/lib) and the test marker that lets
  // bootstrap.sh accept INSTALL_ROOT as uid 0. A test that wants the real layout passes INSTALL_ROOT: ''
  // and must expect a refusal: createBootstrap() already refused to run as real root, so the script
  // cannot get past its own non-root check and write the real /etc.
  b.run = (args, env = {}, cwd = undefined) => {
    const result = spawnSync('bash', [b.script, ...args], {
      encoding: 'utf8',
      timeout: RUN_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      cwd,
      env: {
        PATH: `${bin}:${join(FAKES, 'bootstrap')}:${process.env.PATH}`,
        FAKE_LOG: log,
        BAO_ADDR,
        FLEETBASE_QUADLET_GENERATOR: join(bin, 'generator'),
        FLEETBASE_MEMINFO: join(work, 'meminfo'),
        FLEETBASE_SS: join(FAKES, 'bootstrap', 'ss'),
        FLEETBASE_DF: join(FAKES, 'bootstrap', 'df'),
        TMPDIR: tmp,
        INSTALL_ROOT: root,
        FLEETBASE_TEST_MODE: '1',
        ...env,
      },
    })
    assert.equal(result.error, undefined, `${String(result.error)} running bootstrap.sh ${args.join(' ')}`)
    return result
  }
  // A dry run is allowed to any user: model the operator before sudo.
  b.dryRun = (args, env = {}) => b.run([...args, '--dry-run'], { FAKE_UID: '1000', ...env })
  // A real run that is meant to install.
  b.install = (extra = {}, args = b.args()) => b.run(args, extra)
  b.installOk = (extra = {}) => {
    const result = b.install(extra)
    assert.equal(result.status, 0, result.stderr)
    return result
  }
  b.setMemAvailable = kb => put(join(work, 'meminfo'), `MemTotal:       16000000 kB\nMemAvailable:   ${kb} kB\n`)
  b.listeners = lines => put(join(work, 'listeners'), `${lines.join('\n')}\n`)
  b.owners = lines => put(join(work, 'owners'), `${lines.join('\n')}\n`)
  // The environment that makes the fakes read those files.
  b.fakeEnv = () => ({ FAKE_SS_FILE: join(work, 'listeners'), FAKE_OWNERS: join(work, 'owners') })
  b.symlink = (from, to) => {
    mkdirSync(dirname(b.at(from)), { recursive: true })
    symlinkSync(b.at(to), b.at(from))
  }
  b.rootTree = () => tree(root)
  // Names, types, modes and content hashes: what a "nothing was written" check must compare.
  b.rootState = () => treeState(root)
  // The owners `chown -h` was given for exactly this path (a file is written as <path>.new.<pid> first),
  // in call order. `path` is relative to the root, like `b.at`.
  b.ownersOf = path => {
    const target = b.at(path)
    const owners = []
    for (const line of b.calls()) {
      const [tool, flag, owner, ...rest] = line.split(' ')
      if (tool !== 'chown' || flag !== '-h') continue
      const named = rest.join(' ')
      if (named === target || (named.startsWith(`${target}.new.`) && /^\d+$/.test(named.slice(target.length + 5)))) owners.push(owner)
    }
    return owners
  }
  // The one owner a path was given; fails when it was never chowned or chowned to different owners.
  b.ownerOf = path => {
    const owners = [...new Set(b.ownersOf(path))]
    assert.equal(owners.length, 1, `${path}: owners ${JSON.stringify(owners)} in\n${b.calls().join('\n')}`)
    return owners[0]
  }
  b.readRoot = (...parts) => readFileSync(b.at(...parts), 'utf8')
  return b
}
