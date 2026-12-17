// deploy/vm/bootstrap.sh: the paths it plans to write are all checked against micro-erp before any
// change, a dry run by a user who cannot read /etc/bao-agent says so, and an incomplete checkout is a
// refusal. Harness: bootstrap-harness.mjs.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { FLEETBASE_UID, MICROERP_UID, createBootstrap } from './bootstrap-harness.mjs'
import { put } from './test-helpers.mjs'

let b
beforeEach(() => {
  b = createBootstrap()
})
afterEach(() => {
  try {
    chmodSync(b.at('etc/bao-agent'), 0o755)
  } catch {
    // the directory was never made unreadable
  }
  b.cleanup()
})

const UNIT_DIR = `etc/containers/systemd/users/${FLEETBASE_UID}`
const ALL_UNITS = ['mysql', 'redis', 'mailpit', 'cloudflared', 'application', 'queue', 'scheduler', 'console', 'socket']
const THIRD_PARTY = ['mysql', 'redis', 'mailpit', 'cloudflared']

// The run must exit 2, say `pattern`, write nothing under the root and call no tool.
const refusal = (args, pattern, env = {}) => {
  const before = b.rootState()
  const result = b.run(args, { FAKE_USER_EXISTS: '1', ...env })
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stderr, pattern)
  assert.deepEqual(b.rootState(), before)
  assert.deepEqual(b.calls(), [])
}

describe('the drop-ins bootstrap writes next to the units', () => {
  for (const name of ALL_UNITS) {
    test(`a ${name} drop-in directory that resolves into micro-erp's unit directory is refused before any change`, () => {
      b.symlink(`${UNIT_DIR}/${name}.container.d`, `etc/containers/systemd/users/${MICROERP_UID}`)
      refusal(b.args(), /micro-erp/)
    })
  }

  for (const name of THIRD_PARTY) {
    test(`a ${name} image drop-in that user microerp owns is refused before any change`, () => {
      const file = b.at(UNIT_DIR, `${name}.container.d`, '10-image.conf')
      put(file, '[Container]\nImage=x\n')
      b.owners([`${file} microerp`])
      refusal(b.args(), /10-image\.conf|microerp/, b.fakeEnv())
    })
  }
})

describe('a missing source file', () => {
  test('is refused with exit 2 before any change, naming the file', () => {
    rmSync(b.source('vm', 'sshd-fleetbase.conf'))
    refusal(b.args(), /missing source file .*sshd-fleetbase\.conf/)
  })

  test('the validators next to bootstrap.sh are required too, on a dry run as well', () => {
    rmSync(b.source('vm', 'bootstrap-validators.sh'))
    refusal(b.args(), /missing source file .*bootstrap-validators\.sh/)
    const result = b.dryRun(b.args())
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /bootstrap-validators\.sh/)
  })
})

describe('the OpenBao CA seen by a user who cannot read /etc/bao-agent', {
  skip: process.getuid?.() === 0 && 'root can read the directory whatever its mode',
}, () => {
  const lockAgentDir = () => {
    mkdirSync(b.at('etc/bao-agent'), { recursive: true })
    chmodSync(b.at('etc/bao-agent'), 0o000)
  }

  test('a dry run says the CA could not be checked and carries on', () => {
    lockAgentDir()
    const result = b.dryRun(b.args())
    chmodSync(b.at('etc/bao-agent'), 0o755)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /OpenBao CA could not be checked/)
    assert.match(result.stdout, /^plan: /m)
  })

  test('a real run still refuses when the CA cannot be found', () => {
    lockAgentDir()
    const result = b.run(b.args(), { FAKE_USER_EXISTS: '1' })
    chmodSync(b.at('etc/bao-agent'), 0o755)
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /openbao-ca\.pem/)
    assert.deepEqual(b.calls(), [])
  })
})

describe('the OpenBao CA seen by a user who can read /etc/bao-agent', () => {
  test('a dry run still refuses when the CA is missing', () => {
    rmSync(b.at('etc/bao-agent/openbao-ca.pem'))
    const result = b.dryRun(b.args())
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /openbao-ca\.pem/)
    assert.doesNotMatch(result.stderr, /could not be checked/)
  })
})

describe('the OpenBao CA when /etc/bao-agent does not exist', () => {
  test('a dry run by another user refuses with the CA-missing message, not the warning', () => {
    rmSync(b.at('etc/bao-agent'), { recursive: true })
    const result = b.dryRun(b.args())
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /the OpenBao CA .*openbao-ca\.pem is missing/)
    assert.doesNotMatch(result.stderr, /could not be checked/)
  })
})
