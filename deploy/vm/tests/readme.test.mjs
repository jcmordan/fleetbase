// deploy/vm/README.md is a generic document, and nothing under deploy/ names real infrastructure. The repository is
// public: every address is a documentation address and every host a placeholder or an example.* name.
//
// Exact private terms (host names, user names, domains) are never written here, not even as a denylist. Give them
// in a local file, one term per line, with DEPLOY_DENYLIST=<file>; without it that check is skipped.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const DEPLOY = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const README = readFileSync(join(DEPLOY, 'vm', 'README.md'), 'utf8')

// Every text file under deploy/, as [path relative to deploy/, content].
const textFiles = dir =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return textFiles(path)
    const content = readFileSync(path)
    return content.includes(0) ? [] : [[relative(DEPLOY, path), content.toString('utf8')]]
  })
const FILES = textFiles(DEPLOY)

// "<file>: <match>" for every match of re (global) whose text fails keep.
const findings = (re, keep = () => false) =>
  FILES.flatMap(([file, text]) => [...text.matchAll(re)].filter(m => !keep(m[0])).map(m => `${file}: ${m[0]}`))

const DOCUMENTATION_IP = [/^192\.0\.2\./, /^198\.51\.100\./, /^203\.0\.113\./, /^127\./, /^0\.0\.0\.0$/]
const EXAMPLE_HOST = /(^|\.)example(\.(com|net|org|test|internal))?$/

describe('nothing under deploy/ names real infrastructure', () => {
  test('every IPv4 address is a documentation or loopback address (RFC 5737)', () => {
    const ipv4 = /(?<![\d.])\d{1,3}(\.\d{1,3}){3}(?![\d.])/g
    assert.deepEqual(findings(ipv4, ip => DOCUMENTATION_IP.some(re => re.test(ip))), [])
  })

  test('no host under a private suffix (.internal, .lan, .local, .home.arpa, .corp, .intranet) except example ones', () => {
    const privateHost = /\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(internal|lan|local|home\.arpa|corp|intranet)\b/gi
    assert.deepEqual(findings(privateHost, host => EXAMPLE_HOST.test(host.replace(/\.(internal|lan|local|home\.arpa|corp|intranet)$/i, '.internal'))), [])
  })

  test('no "int." or "internal." subdomain of a real domain', () => {
    const internalSub = /\b[a-z0-9-]+\.(int|internal|intra)\.[a-z0-9-]+\.[a-z]{2,}\b/gi
    assert.deepEqual(findings(internalSub, host => /\.example\.[a-z]+$/i.test(host)), [])
  })

  test('no e-mail address except example and noreply ones', () => {
    const email = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
    assert.deepEqual(findings(email, address => /@(.*\.)?example\.[a-z]+$|^noreply@/i.test(address)), [])
  })

  test(
    'no name of another project',
    { todo: 'bootstrap.sh, the agent files and their tests hard-code the neighbouring stack (user, paths, drop-ins): needs a refactor to neutral, configured names' },
    () => {
      const otherProject = /\bmicro[-_]?erp\b/gi
      assert.deepEqual(findings(otherProject), [])
    },
  )

  const denylist = process.env.DEPLOY_DENYLIST
  test('no term of the private denylist (DEPLOY_DENYLIST)', { skip: denylist ? false : 'DEPLOY_DENYLIST is not set' }, () => {
    const terms = readFileSync(denylist, 'utf8').split('\n').map(t => t.trim()).filter(t => t && !t.startsWith('#'))
    // Report the file and the line number only, never the term.
    const hits = FILES.flatMap(([file, text]) =>
      text.split('\n').flatMap((line, i) => (terms.some(t => line.toLowerCase().includes(t.toLowerCase())) ? [`${file}:${i + 1}`] : [])),
    )
    assert.deepEqual(hits, [])
  })
})

describe('deploy/vm/README.md is a generic document', () => {
  test('it documents the forced command, bootstrap, units and agent', () => {
    for (const heading of ['## The forced command', '## Bootstrap', '## Units and ports', '## Bao Agent']) {
      assert.ok(README.includes(heading), heading)
    }
    for (const verb of ['`deploy uat <api> <console> <socket> <bundle>`', '`status`', '`health`', '`rollback`']) {
      assert.ok(README.includes(verb), verb)
    }
  })

  test('the deploy key line and the bootstrap flag use the CI host placeholder', () => {
    assert.match(README, /restrict,from="<ci-host-ip>",command="\/usr\/local\/bin\/fleetbase-deploy"/)
    assert.match(README, /--jenkins-ip <ci-host-ip> /)
  })

  test('it holds no operator steps: no login sessions and no step-by-step procedure', () => {
    assert.doesNotMatch(README, /runbook/i)
    assert.doesNotMatch(README, /ssh [a-z]+@|sudo -i\b/)
  })
})
