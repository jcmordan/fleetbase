// deploy/vm/bootstrap.sh: the dry run and every refusal. Each refusal exits 2 before anything is written:
// the tree under INSTALL_ROOT is the same afterwards and no tool (useradd, chown, sshd...) was called.
// The files it writes are in bootstrap-install.test.mjs. Harness: bootstrap-harness.mjs.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import {
  BLOB,
  CERT,
  FLEETBASE_UID,
  KEY_LINE,
  MICROERP_UID,
  OTHER_BLOB,
  TUNNEL,
  createBootstrap,
  withFlag,
} from './bootstrap-harness.mjs'
import { put } from './test-helpers.mjs'

let b
beforeEach(() => {
  b = createBootstrap()
})
afterEach(() => b.cleanup())

const AUTHORIZED = `restrict,from="192.0.2.10",command="/usr/local/bin/fleetbase-deploy" ${KEY_LINE}`
const nonCapacity = stdout => stdout.split('\n').filter(line => line && !line.startsWith('capacity:'))

// The run must exit 2, say `pattern` on stderr, write nothing under the root and call no tool.
const refused = (result, pattern, before) => {
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stderr, pattern)
  assert.deepEqual(b.rootState(), before)
  assert.deepEqual(b.calls(), [])
}
const refusal = (args, pattern, env = {}, mode = 'run') => {
  const before = b.rootState()
  const result = mode === 'dry' ? b.dryRun(args, env) : b.run(args, env)
  refused(result, pattern, before)
}

describe('dry run', () => {
  test('prints the authorized_keys line first, then one plan line per action, and writes nothing', () => {
    const before = b.rootState()
    const result = b.dryRun(b.args())
    assert.equal(result.status, 0, result.stderr)
    const lines = nonCapacity(result.stdout)
    assert.equal(lines[0], AUTHORIZED)
    const plan = lines.slice(1)
    assert.ok(plan.length > 20, `${plan.length} planned actions`)
    for (const line of plan) assert.match(line, /^plan: /, line)
    assert.deepEqual(b.calls(), [], 'no tool was run')
    assert.deepEqual(b.rootState(), before)
  })

  test('plans the user, the units, the sshd drop-in, the forced command and the agent, and starts nothing', () => {
    const plan = nonCapacity(b.dryRun(b.args()).stdout).join('\n')
    for (const expected of [
      /useradd .*fleetbase/,
      /enable-linger/,
      /\/etc\/fleetbase\/ssh\/authorized_keys/,
      /\/etc\/fleetbase\/expected\.env/,
      /\/etc\/fleetbase\/api-common\.env/,
      /\/etc\/fleetbase\/mysql-initdb\.d\/10-fleetbase-sandbox\.sql/,
      /\/etc\/fleetbase\/mysql-initdb\.d\/20-fleetbase-storefront\.sql/,
      /\/etc\/fleetbase\/console\/fleetbase\.config\.json/,
      /\/etc\/ssh\/sshd_config\.d\/50-fleetbase\.conf/,
      /sshd -t/,
      /\/usr\/local\/bin\/fleetbase-deploy/,
      /\/usr\/local\/lib\/fleetbase\/apply-fleetbase\.sh/,
      /\/etc\/systemd\/system\/bao-agent-fleetbase\.service/,
      /\/etc\/bao-agent\/fleetbase/,
      /systemctl --user -M fleetbase@\.host daemon-reload/,
      /mysql\.container\.d\/10-image\.conf/,
      /redis\.container\.d\/10-image\.conf/,
      /mailpit\.container\.d\/10-image\.conf/,
      /cloudflared\.container\.d\/10-image\.conf/,
    ]) {
      assert.match(plan, expected)
    }
    assert.doesNotMatch(plan, /systemctl (start|enable)/)
  })

  test('never plans to create the tunnel marker', () => {
    const plan = nonCapacity(b.dryRun(b.args()).stdout).join('\n')
    assert.doesNotMatch(plan, /(write|touch|mkdir|create)\S* .*tunnel-enabled/)
  })

  test('refuses on a dry run too, printing the refusal and no key line', () => {
    b.listeners(['18001 1234'])
    const result = b.dryRun(b.args(), b.fakeEnv())
    assert.equal(result.status, 2)
    assert.match(result.stderr, /port 18001 is in use by uid 1234/)
    assert.doesNotMatch(result.stdout, /restrict/)
  })

  test('works for any user, with no INSTALL_ROOT marker needed', () => {
    const result = b.dryRun(b.args(), { FAKE_UID: '1000', FLEETBASE_TEST_MODE: '' })
    assert.equal(result.status, 0, result.stderr)
  })
})

describe('arguments', () => {
  test('an environment other than uat is refused, prod included', () => {
    for (const word of ['prod', 'staging', 'UAT']) {
      refusal([word, ...b.args().slice(1)], /uat/, {}, 'dry')
    }
  })

  test('no environment at all is refused', () => {
    refusal(b.args().slice(1), /./, {}, 'dry')
  })

  for (const flag of [
    '--jenkins-ip',
    '--authorized-key',
    '--tunnel-id',
    '--console-host',
    '--api-host',
    '--socket-host',
    '--mysql-image',
    '--redis-image',
    '--mailpit-image',
    '--cloudflared-image',
    '--registry',
  ]) {
    test(`${flag} is required`, () => {
      refusal(withFlag(b.args(), flag, null), new RegExp(flag), {}, 'dry')
    })
  }

  test('a missing --jenkins-ip says it is the CI host, the only address the key is accepted from', () => {
    refusal(withFlag(b.args(), '--jenkins-ip', null), /--jenkins-ip <ipv4> is required \(the CI host, the only address the deploy key is accepted from\)/, {}, 'dry')
  })

  test('the flags of micro-erp that Fleetbase does not have are refused as unknown', () => {
    for (const flag of ['--web-host', '--idp-host', '--keycloak-image', '--idp-seeds', '--ca-cert']) {
      refusal([...b.args(), flag, 'x'], new RegExp(flag), {}, 'dry')
    }
  })

  test('an unknown flag is refused', () => {
    refusal([...b.args(), '--force'], /--force/, {}, 'dry')
  })

  for (const ip of ['192.0.2', '192.0.2.256', 'jenkins', '192.0.2.10/32', '192.0.2.010', '::1', '192.0.2.10,192.0.2.11']) {
    test(`jenkins-ip ${JSON.stringify(ip)} is not an IPv4 address`, () => {
      refusal(withFlag(b.args(), '--jenkins-ip', ip), /--jenkins-ip/, {}, 'dry')
    })
  }

  for (const id of ['not-a-uuid', '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f', `${TUNNEL};id`, '']) {
    test(`tunnel id ${JSON.stringify(id)} is refused`, () => {
      refusal(withFlag(b.args(), '--tunnel-id', id), /--tunnel-id/, {}, 'dry')
    })
  }

  test('a missing BAO_ADDR and one that is not https://host[:port] are refused', () => {
    refusal(b.args(), /BAO_ADDR/, { BAO_ADDR: '' }, 'dry')
    refusal(b.args(), /BAO_ADDR/, { BAO_ADDR: 'https://bao.example.test:8200;id' }, 'dry')
  })
})

describe('host names', () => {
  for (const flag of ['--console-host', '--api-host', '--socket-host']) {
    for (const host of ['Fleet-Uat.example.com', 'fleet uat.example.com', 'https://fleet-uat.example.com', 'fleet-uat.example.com/', 'a;b.example', '-leading.example.test', 'trailing-.example.test', 'localhost', '']) {
      test(`${flag} ${JSON.stringify(host)} is not a lowercase host name`, () => {
        const name = flag.slice(2)
        refusal(withFlag(b.args(), flag, host), new RegExp(`${name} must be a lowercase host name`), {}, 'dry')
      })
    }
  }

  test('lowercase names with dashes and several labels are accepted', () => {
    const args = withFlag(withFlag(b.args(), '--console-host', 'a-b.c-d.example.test'), '--api-host', 'x.y')
    assert.equal(b.dryRun(args).status, 0)
  })
})

describe('the registry', () => {
  test('a missing or empty --registry is refused, naming the flag and its form', () => {
    refusal(withFlag(b.args(), '--registry', null), /--registry <host:port> is required/, {}, 'dry')
    refusal(withFlag(b.args(), '--registry', ''), /--registry <host:port> is required/, {}, 'dry')
  })

  const bad = {
    'no port': 'registry.example.internal',
    'port 0': 'registry.example.internal:0',
    'port 65536': 'registry.example.internal:65536',
    'a port with a leading zero': 'registry.example.internal:05000',
    'uppercase letters': 'Registry.example.internal:5000',
    'a scheme': 'https://registry.example.internal:5000',
    'a path': 'registry.example.internal:5000/fleetbase',
    'a sed delimiter': 'registry#example.internal:5000',
    'a shell metacharacter': 'registry.example.internal:5000;id',
    'a leading hyphen': '-registry.example.internal:5000',
  }
  for (const [title, value] of Object.entries(bad)) {
    test(`a registry with ${title} is refused`, () => {
      refusal(withFlag(b.args(), '--registry', value), /--registry must be <host>:<port>/, {}, 'dry')
    })
  }

  test('a host name with a port from 1 to 65535 is accepted', () => {
    for (const value of ['localhost:1', 'registry.example.internal:65535', 'a-b.example.internal:5000']) {
      const result = b.dryRun(withFlag(b.args(), '--registry', value))
      assert.equal(result.status, 0, `${value}: ${result.stderr}`)
    }
  })

  test('the dry run plans the registry file next to the environment marker', () => {
    const plan = nonCapacity(b.dryRun(b.args()).stdout).join('\n')
    assert.match(plan, /^plan: write \/etc\/fleetbase\/image-registry 0644 root:root$/m)
  })
})

describe('images', () => {
  const bad = {
    'a tag only': 'docker.io/library/mysql:8.0-oracle',
    ':latest': 'docker.io/library/mysql:latest',
    'no tag and no digest': 'docker.io/library/mysql',
    'a short digest': 'docker.io/library/mysql@sha256:abc',
    'a 65-hex digest': `docker.io/library/mysql@sha256:${'a'.repeat(65)}`,
    'uppercase hex': `docker.io/library/mysql@sha256:${'A'.repeat(64)}`,
    'a tag and a digest together': `docker.io/library/mysql:8@sha256:${'a'.repeat(63)}`,
    'no registry': `mysql@sha256:${'a'.repeat(64)}`,
    'a shell metacharacter': `docker.io/library/mysql;id@sha256:${'a'.repeat(64)}`,
  }
  for (const flag of ['--mysql-image', '--redis-image', '--mailpit-image', '--cloudflared-image']) {
    for (const [title, image] of Object.entries(bad)) {
      test(`${flag} with ${title} is refused`, () => {
        refusal(withFlag(b.args(), flag, image), new RegExp(`${flag} must be <registry>/<repo>@sha256:<64 hex>`), {}, 'dry')
      })
    }
  }

  test('a digest of 64 lowercase hex characters is accepted', () => {
    assert.equal(b.dryRun(b.args()).status, 0)
  })
})

describe('the deploy key', () => {
  const keys = {
    'carries options': `command="id" ${KEY_LINE}\n`,
    'carries restrict and from': `restrict,from="198.51.100.4" ${KEY_LINE}\n`,
    'is not ed25519': `ssh-rsa ${BLOB} fleetbase-deploy-uat\n`,
    'has the comment of micro-erp': `ssh-ed25519 ${BLOB} micro-erp-deploy-uat\n`,
    'has the prod comment': `ssh-ed25519 ${BLOB} fleetbase-deploy-prod\n`,
    'has no comment': `ssh-ed25519 ${BLOB}\n`,
    'has a free-text comment': `${KEY_LINE} extra\n`,
    'has two lines': `${KEY_LINE}\n${KEY_LINE}\n`,
    'is empty': '',
    'has CRLF line endings': `${KEY_LINE}\r\n`,
    'is a private key': '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n',
  }
  for (const [title, content] of Object.entries(keys)) {
    test(`a key file that ${title} is refused`, () => {
      put(b.keyFile, content)
      const before = b.rootState()
      const result = b.dryRun(b.args())
      refused(result, /--authorized-key/, before)
      assert.doesNotMatch(result.stdout, /restrict/)
    })
  }

  test('a key file that does not exist is refused', () => {
    refusal(withFlag(b.args(), '--authorized-key', join(b.work, 'missing.pub')), /--authorized-key/, {}, 'dry')
  })

  test('a key that micro-erp already trusts is refused, on a real run too', () => {
    put(b.at('etc/micro-erp/ssh/authorized_keys'), `restrict,from="192.0.2.10",command="/usr/local/bin/micro-erp-deploy" ssh-ed25519 ${BLOB} micro-erp-deploy-uat\n`)
    refusal(b.args(), /--authorized-key/)
    refusal(b.args(), /--authorized-key/, {}, 'dry')
  })

  test('a key that micro-erp does not trust is accepted', () => {
    assert.ok(b.readRoot('etc/micro-erp/ssh/authorized_keys').includes(OTHER_BLOB))
    assert.equal(b.dryRun(b.args()).status, 0)
  })
})

describe('what the host must already have', () => {
  test('refuses without the registries drop-in of micro-erp, naming the fix, and makes no copy of its own', () => {
    rmSync(b.at('etc/containers/registries.conf.d/50-micro-erp.conf'))
    refusal(b.args(), /the registries drop-in of micro-erp is missing: run micro-erp's bootstrap first/)
    refusal(b.args(), /the registries drop-in of micro-erp is missing/, {}, 'dry')
    assert.ok(!existsSync(b.at('etc/containers/registries.conf.d/50-fleetbase.conf')))
  })

  test('refuses without the OpenBao CA on the host', () => {
    rmSync(b.at('etc/bao-agent/openbao-ca.pem'))
    refusal(b.args(), /openbao-ca\.pem/)
    refusal(b.args(), /openbao-ca\.pem/, {}, 'dry')
  })

  test('a CA on the host is not rewritten: bootstrap has no --ca-cert flag', () => {
    assert.equal(b.dryRun(b.args()).status, 0)
    assert.equal(b.readRoot('etc/bao-agent/openbao-ca.pem'), CERT)
  })
})

describe('an environment file of another environment', () => {
  test('refuses when /etc/fleetbase/environment says anything but uat', () => {
    put(b.at('etc/fleetbase/environment'), 'prod\n')
    refusal(b.args(), /prod/, {}, 'dry')
    refusal(b.args(), /prod/)
  })

  test('accepts an environment file that says uat', () => {
    put(b.at('etc/fleetbase/environment'), 'uat\n')
    assert.equal(b.dryRun(b.args()).status, 0)
  })
})

describe('an existing stack user', () => {
  test('with a home other than /var/lib/fleetbase is refused before anything changes', () => {
    refusal(b.args(), /home/, { FAKE_USER_EXISTS: '1', FAKE_USER_HOME: '/home/fleetbase' })
  })

  test('with the right home is accepted and not created again', () => {
    const result = b.run(b.args(), { FAKE_USER_EXISTS: '1' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(b.calls().filter(line => line.startsWith('useradd ')).length, 0)
  })
})

describe('INSTALL_ROOT and the user that runs it', () => {
  test('INSTALL_ROOT as root is refused unless the test marker is exactly 1', () => {
    for (const [marker, extra] of [['', []], ['yes', []], ['', ['--dry-run']]]) {
      const before = b.rootState()
      const result = b.run([...b.args(), ...extra], { FAKE_UID: '0', FLEETBASE_TEST_MODE: marker })
      refused(result, /INSTALL_ROOT/, before)
    }
  })

  test('a real run as a non-root user is refused', () => {
    const result = b.run(b.args(), { FAKE_UID: '1000', INSTALL_ROOT: '' })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /root/)
    assert.deepEqual(b.calls(), [])
  })

  test('a dry run as a non-root user needs no INSTALL_ROOT marker', () => {
    assert.equal(b.dryRun(b.args(), { FLEETBASE_TEST_MODE: '' }).status, 0)
  })
})

describe('capacity of the host', () => {
  const MEM = 6291456
  const DISK = 41943040
  const line = /capacity: MemAvailable \d+ kB, \d+ KiB free on \S+/
  const seen = result => result.stdout + result.stderr

  test('a first install with 6291455 kB available is refused, below 6 GiB', () => {
    b.setMemAvailable(MEM - 1)
    refusal(b.args(), /^bootstrap\.sh: refused: MemAvailable 6291455 kB is below 6 GiB$/m)
  })

  test('a first install with exactly 6 GiB available is accepted', () => {
    b.setMemAvailable(MEM)
    assert.equal(b.run(b.args()).status, 0)
  })

  test('a first install with 41943039 KiB free is refused, below 40 GiB, naming the filesystem', () => {
    refusal(b.args(), /refused: .*41943039 KiB free on \S+, below 40 GiB/, { FAKE_DF_KB: String(DISK - 1) })
  })

  test('a first install with exactly 40 GiB free is accepted', () => {
    assert.equal(b.run(b.args(), { FAKE_DF_KB: String(DISK) }).status, 0)
  })

  test('the refusals also happen on a dry run', () => {
    b.setMemAvailable(MEM - 1)
    refusal(b.args(), /MemAvailable 6291455 kB is below 6 GiB/, {}, 'dry')
    b.setMemAvailable(MEM)
    refusal(b.args(), /41943039 KiB free on \S+, below 40 GiB/, { FAKE_DF_KB: String(DISK - 1) }, 'dry')
  })

  test('every run prints both numbers, the first install, a re-run and a dry run alike', () => {
    for (const result of [b.run(b.args()), b.run(b.args(), { FAKE_USER_EXISTS: '1' }), b.dryRun(b.args())]) {
      assert.equal(result.status, 0, result.stderr)
      assert.match(seen(result), line)
    }
  })

  test('prints the numbers it read', () => {
    b.setMemAvailable(7000000)
    const result = b.run(b.args(), { FAKE_DF_KB: '60000000' })
    assert.match(seen(result), /capacity: MemAvailable 7000000 kB, 60000000 KiB free on \S+/)
  })

  test('a re-run with the stack user in place never refuses on capacity, and still says the numbers', () => {
    b.setMemAvailable(1000)
    const result = b.run(b.args(), { FAKE_USER_EXISTS: '1', FAKE_DF_KB: '2000' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(seen(result), /capacity: MemAvailable 1000 kB, 2000 KiB free on \S+/)
  })

  test('measures the filesystem that holds /var/lib/fleetbase, through its nearest existing ancestor', () => {
    b.run(b.args())
    const asked = b.lookups().filter(entry => entry.startsWith('df ')).map(entry => entry.slice(3))
    assert.ok(asked.length > 0, 'df was asked')
    const target = b.at('var/lib/fleetbase')
    for (const path of asked) {
      assert.ok(existsSync(path) || path === target, path)
      assert.ok(target === path || target.startsWith(`${path}/`), `${path} holds ${target}`)
    }
  })
})

describe('loopback ports', () => {
  for (const port of [18000, 18001, 18002, 18025]) {
    test(`a foreign listener on ${port} is refused on a first install`, () => {
      b.listeners([`${port} 1234`])
      refusal(b.args(), new RegExp(`^bootstrap\\.sh: port ${port} is in use by uid 1234: Fleetbase needs 127\\.0\\.0\\.1:${port}$`, 'm'), b.fakeEnv())
    })

    test(`a foreign listener on ${port} is refused on a re-run`, () => {
      b.listeners([`${port} 1234`])
      refusal(b.args(), new RegExp(`port ${port} is in use by uid 1234`), { ...b.fakeEnv(), FAKE_USER_EXISTS: '1' })
    })
  }

  test('any listener at all is refused while the stack user does not exist yet, whoever its uid is', () => {
    b.listeners([`18002 ${FLEETBASE_UID}`])
    refusal(b.args(), new RegExp(`port 18002 is in use by uid ${FLEETBASE_UID}`), b.fakeEnv())
  })

  test('the listener of the stack user itself is the stack running, and no obstacle on a re-run', () => {
    b.listeners([`18000 ${FLEETBASE_UID}`, `18001 ${FLEETBASE_UID}`, `18002 ${FLEETBASE_UID}`, `18025 ${FLEETBASE_UID}`])
    const result = b.run(b.args(), { ...b.fakeEnv(), FAKE_USER_EXISTS: '1' })
    assert.equal(result.status, 0, result.stderr)
  })

  test('a listener of micro-erp on a Fleetbase port is refused', () => {
    b.listeners([`18001 ${MICROERP_UID}`])
    refusal(b.args(), /port 18001 is in use by uid 1002/, { ...b.fakeEnv(), FAKE_USER_EXISTS: '1' })
  })

  test('a listener on another port is none of its business, and all four ports are asked about', () => {
    b.listeners(['18003 1234', '8000 1234'])
    const result = b.dryRun(b.args(), b.fakeEnv())
    assert.equal(result.status, 0, result.stderr)
    const asked = b.lookups().filter(entry => entry.startsWith('ss ')).map(entry => entry.slice(3))
    assert.deepEqual([...new Set(asked)].sort(), ['18000', '18001', '18002', '18025'])
  })

  test('the refusal also happens on a dry run', () => {
    b.listeners(['18000 1234'])
    refusal(b.args(), /port 18000 is in use by uid 1234/, b.fakeEnv(), 'dry')
  })
})

describe('subordinate ids', () => {
  const OVERLAP = 'fleetbase:120000:65536\n'

  test('a range of the stack user that overlaps another user in /etc/subuid is refused', () => {
    put(b.at('etc/subuid'), `deploy:100000:65536\nmicroerp:165536:65536\n${OVERLAP}`)
    refusal(b.args(), /subuid/, { FAKE_USER_EXISTS: '1' })
  })

  test('a range of the stack user that overlaps another user in /etc/subgid is refused', () => {
    put(b.at('etc/subgid'), `deploy:100000:65536\nmicroerp:165536:65536\n${OVERLAP}`)
    refusal(b.args(), /subgid/, { FAKE_USER_EXISTS: '1' })
  })

  test('the refusal also happens on a dry run', () => {
    put(b.at('etc/subuid'), `deploy:100000:65536\n${OVERLAP}`)
    refusal(b.args(), /subuid/, { FAKE_USER_EXISTS: '1' }, 'dry')
  })

  test('a range that ends where the next one starts is not an overlap', () => {
    put(b.at('etc/subuid'), 'deploy:100000:65536\nmicroerp:165536:65536\nfleetbase:231072:65536\n')
    put(b.at('etc/subgid'), 'deploy:100000:65536\nmicroerp:165536:65536\nfleetbase:231072:65536\n')
    assert.equal(b.run(b.args(), { FAKE_USER_EXISTS: '1' }).status, 0)
  })

  test('another user whose range is inside the stack user range is an overlap too', () => {
    put(b.at('etc/subuid'), 'fleetbase:200000:65536\nmicroerp:210000:1000\n')
    refusal(b.args(), /subuid/, { FAKE_USER_EXISTS: '1' })
  })

  test('without a range of its own there is nothing to compare, whatever the others hold', () => {
    put(b.at('etc/subuid'), 'deploy:100000:65536\nmicroerp:120000:65536\n')
    assert.equal(b.run(b.args(), { FAKE_USER_EXISTS: '1' }).status, 0)
  })
})

describe('files and users of micro-erp', () => {
  // Each target is a place bootstrap writes; the link makes it resolve into micro-erp's tree.
  const TARGETS = {
    '/etc/fleetbase': ['etc/fleetbase', 'etc/micro-erp'],
    '/var/lib/fleetbase': ['var/lib/fleetbase', 'var/lib/micro-erp'],
    '/etc/bao-agent/fleetbase': ['etc/bao-agent/fleetbase', 'etc/bao-agent/vm'],
    '/usr/local/lib/fleetbase': ['usr/local/lib/fleetbase', 'usr/local/lib/micro-erp'],
    'the unit directory of the stack user': [`etc/containers/systemd/users/${FLEETBASE_UID}`, `etc/containers/systemd/users/${MICROERP_UID}`],
    'the sshd drop-in': ['etc/ssh/sshd_config.d/50-fleetbase.conf', 'etc/ssh/sshd_config.d/50-micro-erp.conf'],
    'the forced command': ['usr/local/bin/fleetbase-deploy', 'usr/local/bin/micro-erp-deploy'],
    'the agent unit': ['etc/systemd/system/bao-agent-fleetbase.service', 'etc/systemd/system/bao-agent-vm.service'],
  }
  for (const [title, [from, to]] of Object.entries(TARGETS)) {
    test(`refuses when ${title} resolves into micro-erp's files`, () => {
      b.symlink(from, to)
      refusal(b.args(), /micro-erp/, { FAKE_USER_EXISTS: '1' })
      refusal(b.args(), /micro-erp/, { FAKE_USER_EXISTS: '1' }, 'dry')
    })
  }

  test('refuses a target file that micro-erp owns, naming it', () => {
    const file = b.at('usr/local/bin/fleetbase-deploy')
    put(file, '#!/bin/sh\n')
    b.owners([`${file} microerp`])
    refusal(b.args(), /fleetbase-deploy|microerp/, b.fakeEnv())
  })

  test('refuses a target directory that micro-erp owns', () => {
    const dir = b.at('etc/fleetbase')
    mkdirSync(dir, { recursive: true })
    b.owners([`${dir} microerp`])
    refusal(b.args(), /etc\/fleetbase|microerp/, b.fakeEnv())
  })

  test('accepts existing targets that root owns, the way a re-run finds them', () => {
    put(b.at('usr/local/bin/fleetbase-deploy'), '#!/bin/sh\n')
    mkdirSync(b.at('etc/fleetbase'), { recursive: true })
    b.owners([])
    const result = b.run(b.args(), { ...b.fakeEnv(), FAKE_USER_EXISTS: '1' })
    assert.equal(result.status, 0, result.stderr)
  })
})
