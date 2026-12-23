// The MySQL init scripts (deploy/mysql/initdb.d) must create, and grant the app user on, every database the API
// reaches besides its own, because the VM connects as a least-privilege user and not as root. Built-ins only.
//
// The API derives the names from the database of DATABASE_URL (which wins over DB_DATABASE when set):
//   core-api 2.0.13 config/database.connections.php: 'sandbox'    => $database . '_sandbox'
//   storefront-api 0.5.2 server/config/database.connections.php: 'storefront' => $database . '_storefront'
// and `mysql:createdb` creates them all: mysql, sandbox and each extension's extra.fleetbase.create-database.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const DEPLOY = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const INITDB = join(DEPLOY, 'mysql', 'initdb.d')
const read = (...parts) => readFileSync(join(DEPLOY, ...parts), 'utf8')
const SUFFIXES = ['_sandbox', '_storefront']

// Lines of a file without blank lines and comments (`#` for env and units, `--` for SQL).
const lines = text =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#') && !line.startsWith('--'))

const unitEnv = (text, key) => {
  const found = lines(text).find(line => line.startsWith(`Environment=${key}=`))
  return found?.slice(`Environment=${key}=`.length)
}

// The user and database the API renders: DATABASE_URL=mysql://<user>:<password>@<host>/<database>.
const apiDatabaseUrl = () => {
  const found = lines(read('vm', 'bao-agent', 'api.env.ctmpl')).find(line => line.startsWith('DATABASE_URL='))
  assert.ok(found, 'api.env.ctmpl renders no DATABASE_URL')
  const match = found.match(/^DATABASE_URL=mysql:\/\/([^:]+):[^@]+@[^/]+\/([A-Za-z0-9_]+)$/)
  assert.ok(match, `unexpected DATABASE_URL shape: ${found}`)
  return { user: match[1], database: match[2] }
}

const statements = () =>
  readdirSync(INITDB)
    .filter(name => name.endsWith('.sql'))
    .sort()
    .flatMap(name => lines(readFileSync(join(INITDB, name), 'utf8')).join(' ').split(';'))
    .map(statement => statement.replace(/\s+/g, ' ').trim())
    .filter(Boolean)

describe('the MySQL init scripts and the env the VM renders', () => {
  test('the API connects to the database and as the user the MySQL unit creates', () => {
    const unit = read('quadlet', 'mysql.container')
    const { user, database } = apiDatabaseUrl()
    assert.equal(unitEnv(unit, 'MYSQL_DATABASE'), database)
    assert.equal(unitEnv(unit, 'MYSQL_USER'), user)
  })

  test('nothing in api-common.env overrides the database name the API derives the others from', () => {
    for (const key of ['DATABASE_URL', 'DB_DATABASE', 'DB_USERNAME']) {
      assert.ok(!lines(read('env', 'api-common.env')).some(line => line.startsWith(`${key}=`)), `api-common.env sets ${key}`)
    }
  })

  for (const suffix of SUFFIXES) {
    test(`creates <database>${suffix} and grants the app user all privileges on it`, () => {
      const { user, database } = apiDatabaseUrl()
      const name = `${database}${suffix}`
      const all = statements()
      assert.ok(all.includes(`CREATE DATABASE IF NOT EXISTS \`${name}\``), `no CREATE DATABASE for ${name}`)
      assert.ok(all.includes(`GRANT ALL PRIVILEGES ON \`${name}\`.* TO '${user}'@'%'`), `no grant on ${name}`)
    })
  }

  test('creates and grants nothing else: one named database per grant, no global grant, no GRANT OPTION', () => {
    const { user, database } = apiDatabaseUrl()
    const allowed = SUFFIXES.map(suffix => `${database}${suffix}`)
    for (const statement of statements()) {
      if (/^FLUSH PRIVILEGES$/i.test(statement)) continue
      const create = statement.match(/^CREATE DATABASE IF NOT EXISTS `([^`]+)`$/)
      const grant = statement.match(/^GRANT ALL PRIVILEGES ON `([^`]+)`\.\* TO '([^']+)'@'%'$/)
      assert.ok(create || grant, `unexpected statement: ${statement}`)
      assert.ok(allowed.includes((create ?? grant)[1]), `not a database the API uses: ${statement}`)
      if (grant) assert.equal(grant[2], user, statement)
      assert.doesNotMatch(statement, /\*\.\*|GRANT OPTION|%`/i)
    }
  })
})
