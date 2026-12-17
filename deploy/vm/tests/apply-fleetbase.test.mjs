// The Bao Agent hook deploy/vm/bao-agent/apply-fleetbase.sh, run for real against a temp config directory
// with fake systemctl, chown and flock on PATH. The staged files are built here from the contract (the
// templates of D.3 render exactly these lines); the templates it compares against are written next to
// them. Built-ins only, plus bash.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { REPO_ROOT, RUN_TIMEOUT_MS, assertNotRoot, everything as allOutput, installStub, logStub, makeTmp, mode, readLines } from './test-helpers.mjs'

const SCRIPT = join(REPO_ROOT, 'deploy', 'vm', 'bao-agent', 'apply-fleetbase.sh')
const REGISTRY = 'registry.example.internal:5000'
const TUNNEL_ID = '11111111-2222-3333-4444-555555555555'
const OTHER_TUNNEL = '99999999-0000-0000-0000-000000000000'
const CONSOLE_HOST = 'fleet-uat.example.test'
const API_HOST = 'fleet-api-uat.example.test'
const SOCKET_HOST = 'fleet-socket-uat.example.test'
const tunnelToken = (id, secret = 'c2VjcmV0') => Buffer.from(JSON.stringify({ a: 'account', t: id, s: secret })).toString('base64')

// One KV secret with every key the five templates read; the secrets start with SENTINEL so a test can
// prove none of them reaches an output.
const SECRET = {
  APP_KEY: 'base64:SENTINEL-app-key',
  MYSQL_ROOT_PASSWORD: 'SENTINEL-mysql-root',
  MYSQL_PASSWORD: 'SENTINEL-mysql-app',
  SOCKETCLUSTER_AUTH_KEY: 'SENTINEL-socket-auth-key-0123456789abcdef',
  console_host: CONSOLE_HOST,
  api_host: API_HOST,
  TUNNEL_TOKEN: tunnelToken(TUNNEL_ID),
  registry_pull_password: 'SENTINEL-pull',
}

const STAGED = ['api.env', 'mysql.env', 'socket.env', 'cloudflared.env', 'registry-auth.json']
const ENV_FILES = ['api.env', 'mysql.env', 'socket.env', 'cloudflared.env']
const KEYS = {
  'api.env': ['APP_KEY', 'APP_URL', 'CONSOLE_HOST', 'SESSION_DOMAIN', 'DATABASE_URL', 'SOCKETCLUSTER_AUTH_KEY', 'SOCKETCLUSTER_ORIGIN'],
  'mysql.env': ['MYSQL_ROOT_PASSWORD', 'MYSQL_PASSWORD'],
  'socket.env': ['SOCKETCLUSTER_AUTH_KEY', 'SOCKETCLUSTER_OPTIONS'],
  'cloudflared.env': ['TUNNEL_TOKEN'],
}
const bodyOf = (name, s) =>
  ({
    'api.env': [
      `APP_KEY=${s.APP_KEY}`,
      `APP_URL=https://${s.api_host}`,
      `CONSOLE_HOST=https://${s.console_host}`,
      `SESSION_DOMAIN=${s.api_host}`,
      `DATABASE_URL=mysql://fleetbase:${s.MYSQL_PASSWORD}@mysql/fleetbase`,
      `SOCKETCLUSTER_AUTH_KEY=${s.SOCKETCLUSTER_AUTH_KEY}`,
      `SOCKETCLUSTER_ORIGIN=https://${s.console_host}`,
    ],
    'mysql.env': [`MYSQL_ROOT_PASSWORD=${s.MYSQL_ROOT_PASSWORD}`, `MYSQL_PASSWORD=${s.MYSQL_PASSWORD}`],
    'socket.env': [
      `SOCKETCLUSTER_AUTH_KEY=${s.SOCKETCLUSTER_AUTH_KEY}`,
      `SOCKETCLUSTER_OPTIONS={"origins":"https://${s.console_host}:*,wss://${s.console_host}:*"}`,
    ],
    'cloudflared.env': [`TUNNEL_TOKEN=${s.TUNNEL_TOKEN}`],
    'registry-auth.json': [
      `AUTH_JSON={"auths":{"${REGISTRY}":{"auth":"${Buffer.from(`fleetbase-pull:${s.registry_pull_password}`).toString('base64')}"}}}`,
    ],
  })[name]
const staged = (name, s, version) => `${[`KV_VERSION=${version}`, ...bodyOf(name, s)].join('\n')}\n`

let tmp
let config
let log
const path = (...parts) => join(config, ...parts)

// The staged files of one KV generation, with `overrides` on top of the secret.
const stage = (overrides = {}, version = 1, names = STAGED) => {
  for (const name of names) writeFileSync(path('rendered', name), staged(name, { ...SECRET, ...overrides }, version))
}

const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
printf 'systemctl %s\\n' "$*" >> "$FAKE_LOG"
case "$*" in
  *" show "*)
    for unit in \${FAKE_NOT_FOUND:-}; do
      case "$*" in *" $unit") echo not-found; exit 0 ;; esac
    done
    echo loaded
    exit 0
    ;;
esac
`

const run = (env = {}) => {
  const result = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    timeout: RUN_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: {
      PATH: `${join(tmp, 'bin')}:${process.env.PATH}`,
      FAKE_LOG: log,
      FLEETBASE_CONFIG_DIR: config,
      FLEETBASE_TEMPLATE_DIR: join(tmp, 'templates'),
      FLEETBASE_APPLY_LOCK: join(tmp, 'run', 'bao-agent-fleetbase', 'apply.lock'),
      ...env,
    },
  })
  assert.equal(result.error, undefined, String(result.error))
  return result
}
const calls = () => readLines(log)
const systemctl = () => calls().filter(line => line.startsWith('systemctl'))
const restarts = () => systemctl().filter(line => line.includes(' try-restart '))
const restartOf = unit => `systemctl --user -M fleetbase@.host try-restart ${unit}.service`
const promoted = () => readdirSync(path('env')).concat(readdirSync(path('registry')))
const nothingChanged = () => {
  assert.deepEqual(promoted(), [])
  assert.deepEqual(systemctl(), [])
}
const everything = result => allOutput(result, log)

const setup = () => {
  assertNotRoot()
  tmp = makeTmp('apply-fleetbase-')
  config = join(tmp, 'etc-fleetbase')
  log = join(tmp, 'calls.log')
  writeFileSync(log, '')
  mkdirSync(join(tmp, 'bin'))
  for (const name of ['chown', 'flock']) installStub(join(tmp, 'bin'), name, logStub(name))
  installStub(join(tmp, 'bin'), 'systemctl', FAKE_SYSTEMCTL)
  for (const dir of ['rendered', 'env', 'registry']) mkdirSync(path(dir), { recursive: true })
  mkdirSync(join(tmp, 'templates'))
  for (const name of STAGED) {
    const lines = ['KV_VERSION={{ .Data.metadata.version }}', ...(KEYS[name] ?? ['AUTH_JSON=x']).map(key => `${key}={{ .Data.data.${key} }}`)]
    writeFileSync(join(tmp, 'templates', `${name}.ctmpl`), `${lines.join('\n')}\n`)
  }
  writeFileSync(
    path('expected.env'),
    [`EXPECTED_TUNNEL_ID=${TUNNEL_ID}`, `EXPECTED_CONSOLE_HOST=${CONSOLE_HOST}`, `EXPECTED_API_HOST=${API_HOST}`, `EXPECTED_SOCKET_HOST=${SOCKET_HOST}`, ''].join('\n'),
  )
  stage()
}
beforeEach(setup)
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe('the test setup', () => {
  test('refuses to run as root before it makes anything', t => {
    const made = tmp
    t.mock.method(process, 'getuid', () => 0)
    assert.throws(setup, /refuse to run as root/)
    assert.equal(tmp, made, 'no new temp directory was made')
  })
})

describe('one KV generation', () => {
  const waiting = result => {
    assert.equal(result.status, 0, result.stderr)
  }

  test('promotes a complete generation: four env files, the registry login, and the version last', () => {
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(promoted().sort(), ['api.env', 'auth.json', 'cloudflared.env', 'kv_version', 'mysql.env', 'socket.env'])
    assert.equal(readFileSync(path('registry', 'kv_version'), 'utf8'), '1\n')
    const owners = calls().filter(line => line.startsWith('chown '))
    assert.match(owners[owners.length - 1], /registry\/kv_version/)
  })

  test('writes the env files with the stamp FLEETBASE_KV_VERSION=<n> and the staged lines after it', () => {
    assert.equal(run().status, 0)
    for (const name of ENV_FILES) {
      const stagedLines = readFileSync(path('rendered', name), 'utf8').split('\n').slice(1).join('\n')
      assert.equal(readFileSync(path('env', name), 'utf8'), `FLEETBASE_KV_VERSION=1\n${stagedLines}`, name)
      assert.doesNotMatch(readFileSync(path('env', name), 'utf8'), /^KV_VERSION=/m, name)
    }
  })

  test('writes the registry login as the AUTH_JSON value and a newline', () => {
    assert.equal(run().status, 0)
    const text = readFileSync(path('registry', 'auth.json'), 'utf8')
    assert.ok(text.endsWith('}\n'))
    const json = JSON.parse(text)
    assert.deepEqual(Object.keys(json.auths), [REGISTRY])
    assert.equal(Buffer.from(json.auths[REGISTRY].auth, 'base64').toString(), `fleetbase-pull:${SECRET.registry_pull_password}`)
  })

  test('files of two KV versions are never promoted: the generation waits and exits 0', () => {
    assert.equal(run().status, 0)
    const before = Object.fromEntries(promoted().map(name => [name, readFileSync(path(name === 'auth.json' || name === 'kv_version' ? 'registry' : 'env', name), 'utf8')]))
    writeFileSync(log, '')
    stage({ MYSQL_PASSWORD: 'SENTINEL-rotated' }, 2, ['mysql.env'])
    waiting(run())
    for (const name of promoted()) {
      const file = path(name === 'auth.json' || name === 'kv_version' ? 'registry' : 'env', name)
      assert.equal(readFileSync(file, 'utf8'), before[name], name)
    }
    assert.equal(readFileSync(path('registry', 'kv_version'), 'utf8'), '1\n')
    assert.deepEqual(systemctl(), [])
  })

  test('the same mixture one file at a time: nothing happens until the last file of the generation lands', () => {
    assert.equal(run().status, 0)
    writeFileSync(log, '')
    const rotated = { APP_KEY: 'base64:SENTINEL-rotated-app-key' }
    STAGED.slice(0, -1).forEach((name, index) => {
      stage(rotated, 2, [name])
      waiting(run())
      assert.deepEqual(restarts(), [], `after ${index + 1} files`)
      assert.equal(readFileSync(path('registry', 'kv_version'), 'utf8'), '1\n')
    })
    stage(rotated, 2, ['registry-auth.json'])
    assert.equal(run().status, 0)
    assert.equal(readFileSync(path('registry', 'kv_version'), 'utf8'), '2\n')
    assert.match(readFileSync(path('env', 'api.env'), 'utf8'), /^FLEETBASE_KV_VERSION=2$/m)
    assert.match(readFileSync(path('env', 'api.env'), 'utf8'), /^APP_KEY=base64:SENTINEL-rotated-app-key$/m)
    assert.ok(restarts().includes(restartOf('application')))
  })

  test('exits quietly while a staged file is still missing: nothing promoted, nothing restarted', () => {
    rmSync(path('rendered', 'api.env'))
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    nothingChanged()
  })

  test('waits for the registry login as well, which is staged like the rest', () => {
    rmSync(path('rendered', 'registry-auth.json'))
    assert.equal(run().status, 0)
    nothingChanged()
  })

  test('new values next to an old valid tunnel token are not installed, and the wrong-environment token that follows is refused', () => {
    assert.equal(run().status, 0)
    writeFileSync(log, '')
    const password = readFileSync(path('env', 'mysql.env'), 'utf8')
    const next = { MYSQL_ROOT_PASSWORD: 'SENTINEL-rotated-root', TUNNEL_TOKEN: tunnelToken(OTHER_TUNNEL) }
    stage(next, 2, ['api.env', 'mysql.env', 'socket.env', 'registry-auth.json'])
    waiting(run())
    assert.equal(readFileSync(path('env', 'mysql.env'), 'utf8'), password)
    stage(next, 2, ['cloudflared.env'])
    assert.equal(run().status, 1)
    assert.equal(readFileSync(path('env', 'mysql.env'), 'utf8'), password)
    assert.equal(readFileSync(path('registry', 'kv_version'), 'utf8'), '1\n')
    assert.deepEqual(systemctl(), [])
  })

  test('a stamp that is missing or not a number is refused', () => {
    const file = path('rendered', 'socket.env')
    const good = readFileSync(file, 'utf8')
    for (const bad of [good.replace(/^KV_VERSION=\d+\n/, ''), good.replace(/^KV_VERSION=1\n/, 'KV_VERSION=x\n')]) {
      writeFileSync(file, bad)
      const result = run()
      assert.equal(result.status, 1, result.stderr)
      assert.match(result.stderr, /^apply-fleetbase: /)
      nothingChanged()
    }
  })
})

describe('the expected.env guard', () => {
  const refused = (overrides, leak, names) => {
    stage(overrides, 1, names)
    const result = run()
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /^apply-fleetbase: refused: /m)
    if (leak) assert.doesNotMatch(result.stdout + result.stderr, leak)
    nothingChanged()
  }
  const hostOf = host => new RegExp(host.replace(/\./g, '\\.'))

  test('a tunnel token of another tunnel is refused, neither the id nor the token echoed', () => {
    refused({ TUNNEL_TOKEN: tunnelToken(OTHER_TUNNEL) }, new RegExp(`99999999-0000|${tunnelToken(OTHER_TUNNEL)}`))
  })

  test('an APP_URL on another host is refused', () => {
    refused({ api_host: 'prod-api.example.test' }, hostOf('prod-api.example.test'))
  })

  test('a CONSOLE_HOST on another host is refused', () => {
    refused({ console_host: 'prod-console.example.test' }, hostOf('prod-console.example.test'))
  })

  test('a SOCKETCLUSTER_ORIGIN on another host is refused even when CONSOLE_HOST is right', () => {
    const file = path('rendered', 'api.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^SOCKETCLUSTER_ORIGIN=.*$/m, 'SOCKETCLUSTER_ORIGIN=https://evil.example.test'))
    const result = run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /^apply-fleetbase: refused: /m)
    assert.doesNotMatch(result.stdout + result.stderr, /evil\.example/)
    nothingChanged()
  })

  test('a SESSION_DOMAIN on another host is refused', () => {
    const file = path('rendered', 'api.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^SESSION_DOMAIN=.*$/m, 'SESSION_DOMAIN=other.example.test'))
    const result = run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /^apply-fleetbase: refused: /m)
    nothingChanged()
  })

  test('a SESSION_DOMAIN in capital letters is accepted: it is compared in lower case', () => {
    const file = path('rendered', 'api.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^SESSION_DOMAIN=.*$/m, `SESSION_DOMAIN=${API_HOST.toUpperCase()}`))
    assert.equal(run().status, 0)
  })

  test('socket options with an origin more than the console host are refused', () => {
    const file = path('rendered', 'socket.env')
    const extra = readFileSync(file, 'utf8').replace(/"\}$/m, ',https://evil.example.test:*"}')
    writeFileSync(file, extra)
    const result = run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /^apply-fleetbase: refused: /m)
    assert.doesNotMatch(result.stdout + result.stderr, /evil\.example/)
    nothingChanged()
  })

  test('socket options without the wss origin are refused', () => {
    const file = path('rendered', 'socket.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/,wss:\/\/[^"]*/, ''))
    assert.equal(run().status, 1)
    nothingChanged()
  })

  test('socket options for another console host are refused', () => {
    const file = path('rendered', 'socket.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace(new RegExp(CONSOLE_HOST.replace(/\./g, '\\.'), 'g'), 'other.example.test'))
    assert.equal(run().status, 1)
    nothingChanged()
  })

  test('an APP_URL that is not https is refused', () => {
    const file = path('rendered', 'api.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^APP_URL=https:/m, 'APP_URL=http:'))
    assert.equal(run().status, 1)
    nothingChanged()
  })

  test('host case, port and path do not matter, the host itself does', () => {
    const file = path('rendered', 'api.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^APP_URL=.*$/m, `APP_URL=https://${API_HOST.toUpperCase()}:8443/x`))
    assert.equal(run().status, 0)
  })

  test('a token that is not a flat {a, t, s} object is refused', () => {
    const tokenOf = json => Buffer.from(json).toString('base64')
    for (const token of [
      tokenOf(`{"a":"account","t":"${OTHER_TUNNEL}","s":"c2VjcmV0","guard":{"t":"${TUNNEL_ID}"}}`),
      tokenOf(`{"a":"account","t":"${TUNNEL_ID}","t":"${OTHER_TUNNEL}","s":"c2VjcmV0"}`),
      tokenOf(`{"a":"account","t":"${TUNNEL_ID}","s":"c2VjcmV0","x":"1"}`),
      'not-base64-json',
    ]) {
      refused({ TUNNEL_TOKEN: token }, undefined)
      stage()
    }
  })

  test('the three token keys in any order are accepted', () => {
    stage({ TUNNEL_TOKEN: Buffer.from(`{"s":"c2VjcmV0","t":"${TUNNEL_ID}","a":"account"}`).toString('base64') })
    assert.equal(run().status, 0)
  })

  test('a refused render leaves the last good files and their version in place', () => {
    assert.equal(run().status, 0)
    const before = readFileSync(path('env', 'cloudflared.env'), 'utf8')
    writeFileSync(log, '')
    stage({ TUNNEL_TOKEN: tunnelToken(OTHER_TUNNEL), MYSQL_ROOT_PASSWORD: 'SENTINEL-rotated' }, 2)
    assert.equal(run().status, 1)
    assert.equal(readFileSync(path('env', 'cloudflared.env'), 'utf8'), before)
    assert.equal(readFileSync(path('registry', 'kv_version'), 'utf8'), '1\n')
    assert.doesNotMatch(readFileSync(path('env', 'mysql.env'), 'utf8'), /rotated/)
    assert.deepEqual(systemctl(), [])
  })

  test('a missing expected.env key fails closed', () => {
    writeFileSync(path('expected.env'), `EXPECTED_TUNNEL_ID=${TUNNEL_ID}\n`)
    const result = run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /^apply-fleetbase: /)
    nothingChanged()
  })
})

describe('promotion and restarts', () => {
  test('the first apply try-restarts application, queue, scheduler, socket and cloudflared, and never mysql', () => {
    const result = run()
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(restarts().sort(), ['application', 'queue', 'scheduler', 'socket', 'cloudflared'].map(restartOf).sort())
  })

  test('only reads LoadState and try-restarts: it never starts, enables or stops a unit', () => {
    assert.equal(run().status, 0)
    for (const line of systemctl()) {
      assert.match(line, /^systemctl --user -M fleetbase@\.host (try-restart|show -p LoadState --value) [a-z-]+\.service$/)
    }
  })

  test('a second apply with nothing changed restarts nothing', () => {
    assert.equal(run().status, 0)
    writeFileSync(log, '')
    assert.equal(run().status, 0)
    assert.deepEqual(restarts(), [])
  })

  test('a changed api.env alone try-restarts the three API units', () => {
    assert.equal(run().status, 0)
    writeFileSync(log, '')
    stage({ APP_KEY: 'base64:SENTINEL-other-key' })
    assert.equal(run().status, 0)
    assert.deepEqual(restarts().sort(), ['application', 'queue', 'scheduler'].map(restartOf).sort())
  })

  test('a changed mysql.env alone restarts nothing, but the file is promoted', () => {
    assert.equal(run().status, 0)
    writeFileSync(log, '')
    stage({ MYSQL_ROOT_PASSWORD: 'SENTINEL-new-root' })
    assert.equal(run().status, 0)
    assert.deepEqual(restarts(), [])
    assert.match(readFileSync(path('env', 'mysql.env'), 'utf8'), /^MYSQL_ROOT_PASSWORD=SENTINEL-new-root$/m)
  })

  test('a changed socket auth key, which two files carry, restarts the API units and the socket', () => {
    assert.equal(run().status, 0)
    writeFileSync(log, '')
    stage({ SOCKETCLUSTER_AUTH_KEY: 'SENTINEL-new-socket-auth-key-0123456789abcdef' })
    assert.equal(run().status, 0)
    assert.deepEqual(restarts().sort(), ['application', 'queue', 'scheduler', 'socket'].map(restartOf).sort())
  })

  test('a changed tunnel token restarts only cloudflared', () => {
    assert.equal(run().status, 0)
    writeFileSync(log, '')
    stage({ TUNNEL_TOKEN: tunnelToken(TUNNEL_ID, 'cm90YXRlZA==') })
    assert.equal(run().status, 0)
    assert.deepEqual(restarts(), [restartOf('cloudflared')])
  })

  test('a rotated registry login changes the file and restarts nothing', () => {
    assert.equal(run().status, 0)
    const before = readFileSync(path('registry', 'auth.json'), 'utf8')
    writeFileSync(log, '')
    stage({ registry_pull_password: 'SENTINEL-rotated-pull' })
    assert.equal(run().status, 0)
    assert.notEqual(readFileSync(path('registry', 'auth.json'), 'utf8'), before)
    assert.deepEqual(restarts(), [])
  })

  test('units that do not exist yet are skipped, the others restart, the run succeeds', () => {
    const result = run({ FAKE_NOT_FOUND: 'application.service queue.service scheduler.service' })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(restarts().sort(), ['socket', 'cloudflared'].map(restartOf).sort())
  })

  test('still promotes the version when every unit is missing', () => {
    const result = run({ FAKE_NOT_FOUND: 'application.service queue.service scheduler.service socket.service cloudflared.service' })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(restarts(), [])
    assert.equal(readFileSync(path('registry', 'kv_version'), 'utf8'), '1\n')
  })

  test('never prints a secret value', () => {
    const result = run()
    assert.doesNotMatch(everything(result), /SENTINEL/)
    stage({ TUNNEL_TOKEN: tunnelToken(OTHER_TUNNEL), MYSQL_PASSWORD: 'SENTINEL-x' }, 2)
    const refusedResult = run()
    assert.equal(refusedResult.status, 1)
    assert.doesNotMatch(everything(refusedResult), /SENTINEL/)
  })
})

describe('ownership and mode', () => {
  test('env files, the registry login and the version belong to root and the stack group, mode 0640', () => {
    assert.equal(run().status, 0)
    const owners = calls().filter(line => line.startsWith('chown '))
    for (const name of ENV_FILES) {
      assert.ok(owners.some(line => new RegExp(`^chown root:fleetbase \\S*env/${name}`).test(line)), name)
      assert.equal(mode(path('env', name)), 0o640, name)
    }
    for (const name of ['auth.json', 'kv_version']) {
      assert.ok(owners.some(line => new RegExp(`^chown root:fleetbase \\S*registry/${name}`).test(line)), name)
      assert.equal(mode(path('registry', name)), 0o640, name)
    }
  })

  test('owner and mode are repaired when the content is unchanged, and that is not a change', () => {
    assert.equal(run().status, 0)
    chmodSync(path('env', 'mysql.env'), 0o600)
    chmodSync(path('registry', 'auth.json'), 0o644)
    writeFileSync(log, '')
    assert.equal(run().status, 0)
    assert.equal(mode(path('env', 'mysql.env')), 0o640)
    assert.equal(mode(path('registry', 'auth.json')), 0o640)
    assert.ok(calls().some(line => /^chown root:fleetbase \S*env\/mysql\.env/.test(line)))
    assert.deepEqual(restarts(), [])
  })

  test('the stack user is configurable for tests', () => {
    assert.equal(run({ FLEETBASE_USER: 'other' }).status, 0)
    assert.ok(systemctl().every(line => line.includes('-M other@.host')))
    assert.ok(calls().some(line => /^chown root:other /.test(line)))
  })
})

describe('serialization', () => {
  test('takes the apply lock before touching anything, for 900 seconds', () => {
    assert.equal(run().status, 0)
    assert.match(calls()[0], /^flock -w 900 \d+$/)
  })

  test('keeps its lock where the environment says, and creates that directory', () => {
    const lock = join(tmp, 'elsewhere', 'agent', 'apply.lock')
    assert.equal(run({ FLEETBASE_APPLY_LOCK: lock }).status, 0)
    assert.ok(existsSync(join(tmp, 'elsewhere', 'agent')))
  })

  test('defaults to the lock in the agent runtime directory, not the shared /run/lock', () => {
    const script = readFileSync(SCRIPT, 'utf8')
    assert.match(script, /\/run\/bao-agent-fleetbase\/apply\.lock/)
    assert.doesNotMatch(script, /\/run\/lock\//)
  })
})

// The templates the agent really runs, rendered here by a tiny substitute for consul-template: the comment
// block, `with` and `end` lines vanish, `.Data.metadata.version` and `.Data.data.<key>` take the values of the
// test secret, and the one `printf ... | base64Encode` of the registry login is evaluated. `@REGISTRY@` is
// filled in first, as bootstrap.sh does when it installs them.
describe('the shipped templates', () => {
  const SHIPPED = join(REPO_ROOT, 'deploy', 'vm', 'bao-agent')
  const render = (name, version) => {
    const text = readFileSync(join(SHIPPED, `${name}.ctmpl`), 'utf8').replaceAll('@REGISTRY@', REGISTRY)
    const rendered = text
      .replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}\n?/g, '')
      .replace(/^\{\{\s*with secret [^}]*\}\}\n/gm, '')
      .replace(/^\{\{\s*end\s*-?\}\}\n?/gm, '')
      .replace(/\{\{\s*printf "([^"]*)" \.Data\.data\.(\w+) \| base64Encode\s*\}\}/g, (_, format, key) =>
        Buffer.from(format.replace('%s', SECRET[key])).toString('base64'),
      )
      .replace(/\{\{\s*\.Data\.metadata\.version\s*\}\}/g, String(version))
      .replace(/\{\{\s*\.Data\.data\.(\w+)\s*\}\}/g, (_, key) => {
        assert.ok(key in SECRET, `${name} reads ${key}, which the test secret does not define`)
        return SECRET[key]
      })
    assert.doesNotMatch(rendered, /\{\{/, `${name}.ctmpl still has template syntax after rendering`)
    return rendered
  }
  const keysOf = rendered => rendered.split('\n').filter(Boolean).slice(1).map(line => line.split('=')[0])

  test('render the lines the tests stage: the stamp, then exactly the contract keys, in order', () => {
    for (const name of STAGED) {
      assert.equal(render(name, 1), staged(name, SECRET, 1), name)
    }
  })

  test('define the keys of every env file, so the guard allows exactly those', () => {
    for (const name of ENV_FILES) assert.deepEqual(keysOf(render(name, 1)), KEYS[name], name)
  })

  test('are promoted by the guard when the agent renders them, with the templates as the allowed keys', () => {
    for (const name of STAGED) writeFileSync(path('rendered', name), render(name, 5))
    const result = run({ FLEETBASE_TEMPLATE_DIR: SHIPPED })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(path('registry', 'kv_version'), 'utf8'), '5\n')
    for (const name of ENV_FILES) assert.match(readFileSync(path('env', name), 'utf8'), /^FLEETBASE_KV_VERSION=5\n/, name)
    assert.doesNotMatch(result.stdout + result.stderr, /SENTINEL/)
  })

  test('make the guard refuse a render with a key that the template does not define', () => {
    for (const name of STAGED) writeFileSync(path('rendered', name), render(name, 5))
    writeFileSync(path('rendered', 'socket.env'), `${render('socket.env', 5)}EXTRA_KEY=1\n`)
    const result = run({ FLEETBASE_TEMPLATE_DIR: SHIPPED })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /EXTRA_KEY/)
    assert.deepEqual(promoted(), [])
  })
})
