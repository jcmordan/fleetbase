// A harness for the tests of the forced command (deploy/vm/fleetbase-deploy). The script runs for real
// against temp config, state, quadlet and data directories, with fake podman, systemctl, curl, flock,
// logger, id, df and timeout on PATH (deploy/vm/tests/fakes/deploy). Every fake appends one line to a call
// log, so a test can assert what ran, in which order, and what never did. Not a test file.
// Built-ins only, plus /bin/bash and the base tools (tar, cmp, ln, mv, rm, find) of macOS and Linux.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { FAKES, REPO_ROOT, RUN_TIMEOUT_MS, assertNotRoot, digest, installStub, makeTmp, put, readLines, which } from './test-helpers.mjs'

export const SCRIPT = join(REPO_ROOT, 'deploy', 'vm', 'fleetbase-deploy')
export const REGISTRY = 'registry.example.internal:5000'
export const PREFIX = 'fleetbase-deploy: '
export const REFUSED_INPUT = `${PREFIX}refused: invalid command\n`
export const REPOS = { api: 'fleetbase-api', console: 'fleetbase-console', socket: 'fleetbase-socket', bundle: 'fleetbase-deploy-bundle' }
export const PINNED = ['application', 'queue', 'scheduler', 'console', 'socket']
export const DEP_UNITS = 'fleetbase-network.service mysql-data-volume.service api-extensions-volume.service storage-app-volume.service redis.service mailpit.service mysql.service'
export const RESTART_LINE = 'systemctl --user restart application.service queue.service scheduler.service console.service socket.service'
export const AUTH_SENTINEL = 'SENTINEL-registry-auth-9f3a1c'
// Health rounds per deploy in these tests (the real default is 60).
export const RETRIES = 2
export const SECRET_PATTERN = /SENTINEL-/
export const REAL_TIMEOUT = which('timeout') ?? which('gtimeout')

export const ENV_KEYS = {
  'api.env': ['APP_KEY', 'APP_URL', 'CONSOLE_HOST', 'SESSION_DOMAIN', 'DATABASE_URL', 'SOCKETCLUSTER_AUTH_KEY', 'SOCKETCLUSTER_ORIGIN'],
  'mysql.env': ['MYSQL_ROOT_PASSWORD', 'MYSQL_PASSWORD'],
  'socket.env': ['SOCKETCLUSTER_AUTH_KEY', 'SOCKETCLUSTER_OPTIONS'],
  'cloudflared.env': ['TUNNEL_TOKEN'],
}
export const UNITS = {
  'application.container': '[Container]\nContainerName=application\n',
  'queue.container': '[Container]\nContainerName=queue\n',
  'mysql.container': '[Container]\nContainerName=mysql\n',
  'fleetbase.network': '[Network]\nNetworkName=fleetbase\n',
}
const API_COMMON = 'APP_NAME=Fleetbase\nAPP_ENV=production\n'
// The MySQL init scripts, as bootstrap installs them and the bundle carries them (deploy/mysql/initdb.d).
export const INIT_SQL = {
  '10-fleetbase-sandbox.sql': 'CREATE DATABASE IF NOT EXISTS `fleetbase_sandbox`;\n',
  '20-fleetbase-storefront.sql': 'CREATE DATABASE IF NOT EXISTS `fleetbase_storefront`;\n',
}
export const BUNDLE_DIRS = ['deploy/quadlet', 'deploy/env', 'docker-entrypoint-initdb.d']

export const hexOf = value => value.slice('sha256:'.length)
// A release is the four digests of one build: api, console, socket, bundle.
export const release = n => ({ api: digest(`${n}1`), console: digest(`${n}2`), socket: digest(`${n}3`), bundle: digest(`${n}4`) })
export const ref = (kind, value) => `${REGISTRY}/${REPOS[kind]}@${value}`
export const targetLines = rel => `api ${rel.api}\nconsole ${rel.console}\nsocket ${rel.socket}\nbundle ${rel.bundle}\n`
export const absent = path => lstatSync(path, { throwIfNoEntry: false }) === undefined

// Creates a temp world: installed units and configuration, an empty state, the fakes' control directory.
export function createHarness() {
  assertNotRoot()
  const root = makeTmp('fleetbase-deploy-')
  const dir = {
    root,
    bin: join(root, 'bin'),
    stub: join(root, 'stub'),
    config: join(root, 'config'),
    state: join(root, 'state'),
    quadlet: join(root, 'quadlet'),
    data: join(root, 'data'),
    log: join(root, 'stub', 'calls.log'),
  }
  mkdirSync(dir.bin, { recursive: true })
  mkdirSync(dir.data, { recursive: true })
  put(dir.log, '')
  put(join(dir.stub, 'images'), '')
  for (const repo of Object.values(REPOS)) put(join(dir.stub, `rev-${repo}`), 'abc1234\n')
  put(join(dir.config, 'environment'), 'uat\n')
  // What bootstrap.sh --registry writes: the registry every Fleetbase image ref is built from.
  put(join(dir.config, 'image-registry'), `${REGISTRY}\n`)
  put(join(dir.config, 'api-common.env'), API_COMMON)
  for (const [name, body] of Object.entries(INIT_SQL)) put(join(dir.config, 'mysql-initdb.d', name), body)
  put(join(dir.config, 'registry', 'auth.json'), `{"auths":{"x":{"auth":"${AUTH_SENTINEL}"}}}\n`, 0o640)
  put(join(dir.config, 'registry', 'kv_version'), '3\n', 0o640)
  for (const [name, keys] of Object.entries(ENV_KEYS)) writeEnv(dir, name, 3, keys)
  for (const [name, body] of Object.entries(UNITS)) put(join(dir.quadlet, name), body)

  const h = { dir }

  h.calls = () => readLines(dir.log)
  h.callsOf = tool => h.calls().filter(line => line.startsWith(`${tool} `))
  // The message of every `logger -t fleetbase-deploy -- <message>` call, in order.
  h.logged = () => h.callsOf('logger').map(line => line.replace(/^logger -t fleetbase-deploy (?:-- )?/, ''))
  h.guardedCalls = () => h.calls().filter(line => /^(podman|systemctl|curl|timeout) /.test(line))
  // The calls from index `from` on.
  h.since = from => h.calls().slice(from)
  h.podmanCalls = () => h.callsOf('podman')
  h.noLogLevelCalls = () => (existsSync(join(dir.stub, 'no-log-level.log')) ? readLines(join(dir.stub, 'no-log-level.log')) : [])

  h.cleanup = () => rmSync(root, { recursive: true, force: true })
  h.control = (name, text = '') => put(join(dir.stub, name), text)
  h.uncontrol = name => rmSync(join(dir.stub, name), { force: true })
  h.images = () => readLines(join(dir.stub, 'images'))

  h.dropinPath = (unit, name = '10-image.conf') => join(dir.quadlet, `${unit}.container.d`, name)
  h.dropinText = (unit, name) => readFileSync(h.dropinPath(unit, name), 'utf8')
  h.linkTarget = name => readlinkSync(join(dir.state, name))
  h.bundleDir = value => join(dir.state, 'bundles', hexOf(value))
  h.bundles = () => (existsSync(join(dir.state, 'bundles')) ? readdirSync(join(dir.state, 'bundles')).sort() : [])
  // What a failed run must leave exactly as it found it.
  h.snapshot = () => ({
    dropins: PINNED.map(unit => (existsSync(h.dropinPath(unit)) ? h.dropinText(unit) : null)),
    prev: PINNED.map(unit => existsSync(h.dropinPath(unit, '10-image.conf.prev'))),
    current: absent(join(dir.state, 'current')) ? null : h.linkTarget('current'),
    previous: absent(join(dir.state, 'previous')) ? null : h.linkTarget('previous'),
    bundles: h.bundles(),
    images: h.images(),
  })
  h.expectedDropin = (kind, value) => `[Container]\nImage=${ref(kind, value)}\n`

  // The archive the fake `podman export` streams: the paths the script requires, 0600 in 0700 directories.
  h.makeBundle = (value, { omit, units = UNITS, common = API_COMMON, sql = {}, extra } = {}) => {
    const root_ = join(dir.stub, `bundle-${hexOf(value)}`)
    const files = { 'deploy/env/api-common.env': common }
    // `sql` replaces the body of the init scripts it names.
    for (const [name, body] of Object.entries({ ...INIT_SQL, ...sql })) files[`docker-entrypoint-initdb.d/${name}`] = body
    for (const [name, body] of Object.entries(units)) files[`deploy/quadlet/${name}`] = body
    for (const [rel, body] of Object.entries(files)) {
      if (omit && rel.startsWith(omit)) continue
      put(join(root_, rel), body, 0o600)
    }
    for (const path of BUNDLE_DIRS) {
      if (path !== omit) mkdirSync(join(root_, path), { recursive: true, mode: 0o700 })
    }
    if (extra) extra(root_)
  }
  // A `sleep` that logs `sleep <args>` and returns at once, ahead of the real one on PATH. Installed only by
  // the tests that look at the pause between health rounds: the fake `podman run` of a hanging migration
  // needs the real one.
  h.fakeSleep = () => installStub(dir.bin, 'sleep', '#!/bin/bash\necho "sleep $*" >> "$STUB_LOG"\n')

  h.run = (command, extra = {}) => {
    const childEnv = {
      PATH: `${dir.bin}:${join(FAKES, 'deploy')}:/usr/bin:/bin`,
      STUB_LOG: dir.log,
      STUB_DIR: dir.stub,
      REAL_TIMEOUT: REAL_TIMEOUT ?? '',
      FLEETBASE_CONFIG_DIR: dir.config,
      FLEETBASE_STATE_DIR: dir.state,
      FLEETBASE_DATA_DIR: dir.data,
      FLEETBASE_QUADLET_DIR: dir.quadlet,
      FLEETBASE_HEALTH_RETRIES: String(RETRIES),
      FLEETBASE_HEALTH_DELAY: '0',
      XDG_RUNTIME_DIR: join(root, 'xdg'),
      HOME: join(root, 'home'),
      ...extra,
    }
    if (command !== undefined) childEnv.SSH_ORIGINAL_COMMAND = command
    for (const [key, value] of Object.entries(childEnv)) {
      if (value === undefined) delete childEnv[key]
    }
    const result = spawnSync(SCRIPT, [], { env: childEnv, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, killSignal: 'SIGKILL' })
    assert.equal(result.error, undefined, `${String(result.error)} running ${JSON.stringify(command)}`)
    return result
  }
  h.deploy = (rel, extra) => {
    if (!existsSync(join(dir.stub, `bundle-${hexOf(rel.bundle)}`))) h.makeBundle(rel.bundle)
    return h.run(`deploy uat ${rel.api} ${rel.console} ${rel.socket} ${rel.bundle}`, extra)
  }
  // A deploy that must succeed.
  h.deployOk = (rel, extra) => {
    const result = h.deploy(rel, extra)
    assert.equal(result.status, 0, result.stderr)
    return result
  }
  return h
}

// Writes an installed env file: the stamp line, then every key with a fake secret value.
export function writeEnv(dir, name, version, keys, overrides = {}) {
  const lines = [`FLEETBASE_KV_VERSION=${version}`, ...keys.map(key => `${key}=${key in overrides ? overrides[key] : `SENTINEL-${key}-7c41`}`)]
  put(join(dir.config, 'env', name), `${lines.join('\n')}\n`, 0o640)
}

// What the call log shows as the milestones of one deploy, consecutive repeats merged.
export const phases = calls => {
  const labels = []
  for (const line of calls) {
    let label = null
    if (line.startsWith('podman pull ')) label = 'pull'
    else if (line.startsWith('podman image inspect ')) label = 'labels'
    else if (line.startsWith('podman create ')) label = 'unpack'
    else if (line.startsWith('systemctl --user start ')) label = 'start-dependencies'
    else if (line.startsWith('timeout ')) label = 'migrate'
    else if (line.startsWith('systemctl --user restart ')) label = 'restart'
    else if (line.startsWith('curl ')) label = 'probe'
    else if (line.startsWith('podman images ')) label = 'prune'
    if (label && labels[labels.length - 1] !== label) labels.push(label)
  }
  return labels
}

// The `podman` words of a `timeout ... podman ... ` line, with the log-level pin dropped.
export const withoutPin = line => line.replace(' --log-level=warn', '')
