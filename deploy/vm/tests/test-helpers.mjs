// Helpers shared by the VM and bundle tests under deploy/. Not a test file: the name has no `.test.`,
// so `node --test 'deploy/**/*.test.mjs'` skips it. Built-ins only.
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

// The directory of the fake tools that are real files (one folder per script under test).
export const FAKES = join(dirname(fileURLToPath(import.meta.url)), 'fakes')

// The longest a script under test may run (milliseconds). A hung script or fake then fails its own test
// with ETIMEDOUT instead of holding the CI job until its limit.
export const RUN_TIMEOUT_MS = 60_000

// The text without its comment lines (`#` or `;`), for checks that must not match prose.
export const code = text =>
  text
    .split('\n')
    .filter(line => !/^\s*[#;]/.test(line))
    .join('\n')

// The permission bits of a path (rwx only).
export const mode = path => statSync(path).mode & 0o777

// The permission bits including setuid, setgid and sticky.
export const fullMode = path => statSync(path).mode & 0o7777

// A fresh temp directory named `<prefix>XXXXXX`, with symlinks resolved (macOS keeps /var -> /private/var),
// so a path built from it equals what `realpath` prints.
export const makeTmp = prefix => realpathSync(mkdtempSync(join(tmpdir(), prefix)))

// The non-empty lines of a text file (a stub call log, an image list).
export const readLines = path => readFileSync(path, 'utf8').split('\n').filter(Boolean)

// Every entry under `dir`, relative to it, directories included. Empty when `dir` does not exist.
export const tree = dir => {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? [entry.name, ...tree(join(dir, entry.name)).map(child => join(entry.name, child))] : [entry.name],
  )
}

// Every entry under `dir` with what a "nothing changed" check must see: type, permission bits, and the
// content hash of a file or the target of a link. A file rewritten with other text, or chmod-ed, differs;
// a file only touched does not.
export const treeState = dir => {
  if (!existsSync(dir)) return []
  const entries = []
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name)
      const name = join(prefix, entry.name)
      const info = lstatSync(full)
      const bits = (info.mode & 0o7777).toString(8)
      if (entry.isSymbolicLink()) entries.push(`${name} link ${readlinkSync(full)}`)
      else if (entry.isDirectory()) {
        entries.push(`${name} dir ${bits}`)
        walk(full, name)
      } else entries.push(`${name} file ${bits} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`)
    }
  }
  walk(dir, '')
  return entries
}

// The test world only writes under temp directories, through variables the scripts honour. Run as real root,
// one stray unprefixed path in a script would write the real /etc, so the harnesses refuse to run at all.
// `uid` is a parameter so a test can prove the refusal without being root.
export const assertNotRoot = (uid = process.getuid?.()) => {
  if (uid === 0) throw new Error('the deploy tests refuse to run as root: a script that misses its temp prefix would write the real /etc. Run them as a normal user.')
}

// The standard output, the standard error and the call log of one run, for "no secret leaked anywhere" checks.
export const everything = (result, logPath) => result.stdout + result.stderr + readFileSync(logPath, 'utf8')

// Writes a fixture file and sets its mode. Parent directories are created 0700, so a test can tell
// whether the script under test made extracted ones readable.
export const put = (path, text, fileMode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, text)
  chmodSync(path, fileMode)
}

// Installs an executable stub named `name` with the given body into `binDir` (0755).
export const installStub = (binDir, name, body) => {
  writeFileSync(join(binDir, name), body)
  chmodSync(join(binDir, name), 0o755)
}

// The body of a stub that appends `<name> <args>` to the file named by $FAKE_LOG and does nothing else.
export const logStub = name => `#!/usr/bin/env bash
printf '${name} %s\\n' "$*" >> "$FAKE_LOG"
`

// A fake digest: `sha256:` and 64 hex characters made of one repeated pair.
export const digest = pair => `sha256:${pair.repeat(32)}`

// The first executable named `name` on the real PATH, or null.
export const which = name => {
  for (const dir of (process.env.PATH ?? '').split(':').filter(Boolean)) {
    const path = join(dir, name)
    if (existsSync(path)) return path
  }
  return null
}
