// The guards the harnesses rely on: the refusal to run as root and the snapshot that "nothing changed"
// checks compare. Built-ins only.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { createBootstrap } from './bootstrap-harness.mjs'
import { createHarness } from './deploy-harness.mjs'
import { assertNotRoot, makeTmp, treeState } from './test-helpers.mjs'

describe('the refusal to run as root', () => {
  test('throws for uid 0, naming the real /etc', () => {
    assert.throws(() => assertNotRoot(0), /refuse to run as root.*real \/etc/)
  })

  test('lets any other user through', () => {
    for (const uid of [1, 501, 1000, 65534]) assert.doesNotThrow(() => assertNotRoot(uid), String(uid))
  })

  // The harnesses read the uid when they are called, so a root user can be played by the suite's own one.
  test('is what the bootstrap and deploy harnesses call first: as root neither is built', t => {
    t.mock.method(process, 'getuid', () => 0)
    assert.throws(() => createBootstrap(), /refuse to run as root/)
    assert.throws(() => createHarness(), /refuse to run as root/)
  })

  test('lets both harnesses be built by a normal user', t => {
    t.mock.method(process, 'getuid', () => 1000)
    const b = createBootstrap()
    const h = createHarness()
    b.cleanup()
    h.cleanup()
  })
})

describe('the tree snapshot', () => {
  let dir
  let outside
  beforeEach(() => {
    dir = makeTmp('tree-state-')
    outside = makeTmp('tree-state-outside-')
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', 'file'), 'one\n')
    // Whatever the umask of the person running the suite: the mode test starts from a known mode.
    chmodSync(join(dir, 'sub', 'file'), 0o644)
    symlinkSync('sub/file', join(dir, 'link'))
    writeFileSync(join(outside, 'target'), 'one\n')
    symlinkSync(join(outside, 'target'), join(dir, 'outside-link'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  test('is empty for a directory that does not exist', () => {
    assert.deepEqual(treeState(join(dir, 'missing')), [])
  })

  test('is the same when nothing changed', () => {
    assert.deepEqual(treeState(dir), treeState(dir))
  })

  test('differs when a file is rewritten with the same name and size', () => {
    const before = treeState(dir)
    writeFileSync(join(dir, 'sub', 'file'), 'two\n')
    assert.notDeepEqual(treeState(dir), before)
  })

  test('differs when a mode changes', () => {
    const before = treeState(dir)
    chmodSync(join(dir, 'sub', 'file'), 0o600)
    assert.notDeepEqual(treeState(dir), before)
  })

  test('differs when a link is pointed elsewhere', () => {
    const before = treeState(dir)
    rmSync(join(dir, 'link'))
    symlinkSync('sub', join(dir, 'link'))
    assert.notDeepEqual(treeState(dir), before)
  })

  test('does not read through a link to a file outside the tree', () => {
    const before = treeState(dir)
    writeFileSync(join(outside, 'target'), 'two, and longer\n')
    chmodSync(join(outside, 'target'), 0o600)
    assert.deepEqual(treeState(dir), before)
  })

  test('differs when a file is added', () => {
    const before = treeState(dir)
    writeFileSync(join(dir, 'new'), '')
    assert.notDeepEqual(treeState(dir), before)
  })
})
