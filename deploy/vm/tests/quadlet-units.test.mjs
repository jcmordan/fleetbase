// Static checks of the Quadlet units the VM runs (deploy/quadlet): every directive of contract section C,
// loopback-only publishing, images from drop-ins only, nothing that couples the lifecycle of one unit to
// another. Text parsing only. Built-ins only.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { REPO_ROOT, code } from './test-helpers.mjs'

const DIR = join(REPO_ROOT, 'deploy', 'quadlet')
const names = existsSync(DIR) ? readdirSync(DIR).sort() : []
// A missing unit fails the test that asks for it, instead of reading as an empty file.
const read = name => {
  assert.ok(names.includes(name), `deploy/quadlet/${name} is missing`)
  return readFileSync(join(DIR, name), 'utf8')
}

// A unit file as { Section: { Key: [values in file order] } }, comments left out.
const parse = text => {
  const unit = {}
  let section = null
  for (const line of code(text).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const header = /^\[([A-Za-z]+)\]$/.exec(trimmed)
    if (header) {
      section = header[1]
      assert.ok(!(section in unit), `[${section}] appears twice: the second block would hide the first`)
      unit[section] = {}
      continue
    }
    const at = trimmed.indexOf('=')
    assert.ok(section && at > 0, `not a directive: ${line}`)
    const key = trimmed.slice(0, at)
    ;(unit[section][key] ??= []).push(trimmed.slice(at + 1))
  }
  return unit
}
// Directive order within a section is free, and so is the order of the values of a repeated key and of the
// words of Wants and After; the order of EnvironmentFile is not (the later file wins).
const normalize = unit =>
  Object.fromEntries(
    Object.entries(unit).map(([section, keys]) => [
      section,
      Object.fromEntries(
        Object.entries(keys)
          .map(([key, values]) => {
            if (key === 'EnvironmentFile') return [key, values]
            if (key === 'Wants' || key === 'After') return [key, values.join(' ').split(/\s+/).sort()]
            return [key, [...values].sort()]
          })
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    ]),
  )
const values = (name, section, key) => parse(read(name))[section]?.[key] ?? []

const NET = 'fleetbase.network'
const API_ENV = ['/etc/fleetbase/api-common.env', '/etc/fleetbase/env/api.env']
const API_VOLUMES = ['api-extensions.volume:/fleetbase/api/extensions', 'storage-app.volume:/fleetbase/api/storage/app']
const API_UNIT = ['mysql.service redis.service mailpit.service']
const WANTED = { WantedBy: ['default.target'] }
const restart = (policy, extra = {}) => ({ Restart: [policy], RestartSec: ['5'], ...extra })
const apiContainer = (name, extra = {}) => ({
  ContainerName: [name],
  Pull: ['never'],
  Network: [NET],
  EnvironmentFile: API_ENV,
  Volume: API_VOLUMES,
  ...extra,
})

const EXPECTED = {
  'fleetbase.network': { Network: { NetworkName: ['fleetbase'] } },
  'mysql-data.volume': { Volume: { VolumeName: ['fleetbase-mysql-data'] } },
  'api-extensions.volume': { Volume: { VolumeName: ['fleetbase-api-extensions'] } },
  'storage-app.volume': { Volume: { VolumeName: ['fleetbase-storage-app'] } },
  'mysql.container': {
    Unit: { Description: ['Fleetbase MySQL'], ConditionPathExists: ['/etc/fleetbase/env/mysql.env'] },
    Container: {
      ContainerName: ['mysql'],
      Network: [NET],
      Exec: ['mysqld --skip-log-bin'],
      EnvironmentFile: ['/etc/fleetbase/env/mysql.env'],
      Environment: ['MYSQL_DATABASE=fleetbase', 'MYSQL_USER=fleetbase'],
      Volume: ['mysql-data.volume:/var/lib/mysql', '/etc/fleetbase/mysql-initdb.d:/docker-entrypoint-initdb.d:ro'],
      HealthCmd: ['mysqladmin ping -h 127.0.0.1 --silent'],
      HealthInterval: ['10s'],
      HealthTimeout: ['5s'],
      HealthRetries: ['5'],
      HealthStartPeriod: ['120s'],
      Notify: ['healthy'],
    },
    Service: restart('on-failure', { TimeoutStartSec: ['600'] }),
    Install: WANTED,
  },
  'redis.container': {
    Unit: { Description: ['Fleetbase Redis'] },
    Container: {
      ContainerName: ['redis'],
      Network: [NET],
      HealthCmd: ['redis-cli ping'],
      HealthInterval: ['10s'],
      HealthTimeout: ['5s'],
      HealthRetries: ['5'],
      Notify: ['healthy'],
    },
    Service: restart('on-failure'),
    Install: WANTED,
  },
  'mailpit.container': {
    Unit: { Description: ['Fleetbase Mailpit (UAT mail catcher, loopback UI only)'] },
    Container: { ContainerName: ['mailpit'], Network: [NET], PublishPort: ['127.0.0.1:18025:8025'] },
    Service: restart('on-failure'),
    Install: WANTED,
  },
  'application.container': {
    Unit: { Description: ['Fleetbase API (Octane)'], Wants: API_UNIT, After: API_UNIT },
    Container: apiContainer('application', { PublishPort: ['127.0.0.1:18000:8000'] }),
    Service: restart('on-failure', { TimeoutStartSec: ['300'] }),
    Install: WANTED,
  },
  'queue.container': {
    Unit: { Description: ['Fleetbase queue worker'], Wants: API_UNIT, After: API_UNIT },
    Container: apiContainer('queue', { Exec: ['php artisan queue:work'] }),
    Service: restart('always'),
    Install: WANTED,
  },
  'scheduler.container': {
    Unit: { Wants: API_UNIT, After: API_UNIT },
    Container: apiContainer('scheduler', { Exec: ['go-crond --verbose root:./crontab'] }),
    Service: restart('on-failure'),
    Install: WANTED,
  },
  'console.container': {
    Unit: { Description: ['Fleetbase console (nginx)'] },
    Container: {
      ContainerName: ['console'],
      Pull: ['never'],
      Network: [NET],
      PublishPort: ['127.0.0.1:18001:4200'],
      Volume: ['/etc/fleetbase/console/fleetbase.config.json:/usr/share/nginx/html/fleetbase.config.json:ro'],
    },
    Service: restart('on-failure'),
    Install: WANTED,
  },
  'socket.container': {
    Unit: { Description: ['Fleetbase socket server'] },
    Container: {
      ContainerName: ['socket'],
      Pull: ['never'],
      Network: [NET],
      PublishPort: ['127.0.0.1:18002:8000'],
      EnvironmentFile: ['/etc/fleetbase/env/socket.env'],
      Environment: [
        'SOCKETCLUSTER_AUTH_ENABLED=true',
        'SOCKETCLUSTER_AUTH_MODE=log',
        'SOCKETCLUSTER_AUTHORIZE_URL=http://application:8000/int/v1/socket/authorize',
      ],
    },
    Service: restart('on-failure'),
    Install: WANTED,
  },
  'cloudflared.container': {
    Unit: {
      Description: ['Fleetbase Cloudflare tunnel'],
      After: ['console.service application.service socket.service'],
      ConditionPathExists: ['/etc/fleetbase/tunnel-enabled'],
    },
    Container: {
      ContainerName: ['cloudflared'],
      Network: [NET],
      Exec: ['tunnel --loglevel info --metrics 127.0.0.1:20241 run --protocol http2'],
      EnvironmentFile: ['/etc/fleetbase/env/cloudflared.env'],
      HealthCmd: ['["cloudflared","tunnel","--metrics","127.0.0.1:20241","ready"]'],
      HealthInterval: ['30s'],
      HealthTimeout: ['10s'],
      HealthRetries: ['4'],
      HealthStartPeriod: ['60s'],
      HealthOnFailure: ['kill'],
    },
    Service: restart('on-failure'),
    Install: WANTED,
  },
}
const CONTAINERS = Object.keys(EXPECTED).filter(name => name.endsWith('.container')).map(name => name.replace('.container', ''))
const DEPLOYED = ['application', 'queue', 'scheduler', 'console', 'socket']
const THIRD_PARTY = ['mysql', 'redis', 'mailpit', 'cloudflared']

describe('the unit set', () => {
  test('is the network, three volumes and nine containers, and nothing else', () => {
    assert.deepEqual(names, Object.keys(EXPECTED).sort())
  })

  test('every file starts with a comment header', () => {
    for (const name of names) assert.match(read(name).trimStart(), /^#/, name)
  })

  for (const [name, expected] of Object.entries(EXPECTED)) {
    test(`${name} has exactly the directives of the contract`, () => {
      const actual = parse(read(name))
      if (name === 'scheduler.container') delete actual.Unit.Description
      assert.deepEqual(normalize(actual), normalize(expected))
    })
  }
})

describe('publishing', () => {
  test('only application, console, socket and mailpit publish a port, each on the loopback address', () => {
    const published = Object.fromEntries(names.map(name => [name, values(name, 'Container', 'PublishPort')]).filter(([, ports]) => ports.length > 0))
    assert.deepEqual(published, {
      'application.container': ['127.0.0.1:18000:8000'],
      'console.container': ['127.0.0.1:18001:4200'],
      'mailpit.container': ['127.0.0.1:18025:8025'],
      'socket.container': ['127.0.0.1:18002:8000'],
    })
    for (const ports of Object.values(published)) for (const port of ports) assert.match(port, /^127\.0\.0\.1:/)
  })

  test('mysql, redis, queue, scheduler and cloudflared publish nothing, and 8001, 3306 and 6379 are never published', () => {
    for (const name of ['mysql', 'redis', 'queue', 'scheduler', 'cloudflared']) assert.deepEqual(values(`${name}.container`, 'Container', 'PublishPort'), [], name)
    for (const unit of names) assert.doesNotMatch(code(read(unit)), /PublishPort=.*:(8001|3306|6379)\b/, unit)
  })

  test('nothing updates itself', () => {
    for (const name of names) assert.doesNotMatch(code(read(name)), /AutoUpdate/, name)
  })
})

describe('images', () => {
  test('no unit carries an Image=: the five deployed units get theirs from the deploy, the other four from bootstrap', () => {
    for (const name of CONTAINERS) assert.deepEqual(values(`${name}.container`, 'Container', 'Image'), [], name)
  })

  test('the five deployed units never pull: the forced command pulls by digest', () => {
    for (const name of DEPLOYED) assert.deepEqual(values(`${name}.container`, 'Container', 'Pull'), ['never'], name)
  })

  test('the third-party units keep the default pull policy, so the stack user pulls them on first start', () => {
    for (const name of THIRD_PARTY) assert.deepEqual(values(`${name}.container`, 'Container', 'Pull'), [], name)
  })

  test('every container joins the fleetbase network under its own name', () => {
    for (const name of CONTAINERS) {
      assert.deepEqual(values(`${name}.container`, 'Container', 'ContainerName'), [name], name)
      assert.deepEqual(values(`${name}.container`, 'Container', 'Network'), [NET], name)
    }
  })
})

describe('start order and restarts', () => {
  test('the queue worker restarts always, as queue:restart makes it exit 0; the others on failure', () => {
    assert.deepEqual(values('queue.container', 'Service', 'Restart'), ['always'])
    for (const name of CONTAINERS.filter(unit => unit !== 'queue')) assert.deepEqual(values(`${name}.container`, 'Service', 'Restart'), ['on-failure'], name)
  })

  test('no unit is Required, bound to or part of another: restarting one must not move the rest', () => {
    for (const name of names) assert.doesNotMatch(code(read(name)), /^(Requires|BindsTo|PartOf|Upholds|Requisite)=/m, name)
  })

  test('the API units Want their dependencies and start after them, mysql first', () => {
    for (const name of ['application', 'queue', 'scheduler']) {
      assert.deepEqual(values(`${name}.container`, 'Unit', 'Wants').join(' ').split(' ').sort(), ['mailpit.service', 'mysql.service', 'redis.service'], name)
      assert.deepEqual(values(`${name}.container`, 'Unit', 'After').join(' ').split(' ').sort(), ['mailpit.service', 'mysql.service', 'redis.service'], name)
    }
  })

  test('mysql and redis report ready only when healthy, mysql with a 600 s start timeout and a TCP probe', () => {
    for (const name of ['mysql', 'redis']) assert.deepEqual(values(`${name}.container`, 'Container', 'Notify'), ['healthy'], name)
    assert.deepEqual(values('mysql.container', 'Service', 'TimeoutStartSec'), ['600'])
    assert.deepEqual(values('mysql.container', 'Container', 'HealthCmd'), ['mysqladmin ping -h 127.0.0.1 --silent'])
  })

  test('mysql does not start before the root-owned env file exists', () => {
    assert.deepEqual(values('mysql.container', 'Unit', 'ConditionPathExists'), ['/etc/fleetbase/env/mysql.env'])
  })

  test('every container starts with the user manager', () => {
    for (const name of CONTAINERS) assert.deepEqual(values(`${name}.container`, 'Install', 'WantedBy'), ['default.target'], name)
  })
})

describe('cloudflared', () => {
  test('comes back after a reboot only where the root-owned marker exists, and the condition sits in [Unit]', () => {
    assert.deepEqual(values('cloudflared.container', 'Unit', 'ConditionPathExists'), ['/etc/fleetbase/tunnel-enabled'])
    const unitSection = code(read('cloudflared.container')).split(/^\[Container\]/m)[0]
    assert.match(unitSection, /^ConditionPathExists=\/etc\/fleetbase\/tunnel-enabled$/m)
  })

  test('is the only unit gated by the marker', () => {
    for (const name of names.filter(unit => unit !== 'cloudflared.container')) assert.doesNotMatch(read(name), /tunnel-enabled/, name)
  })

  test('probes with its own `tunnel ready` in exec form, and a failing probe kills the container', () => {
    const [probe, ...more] = values('cloudflared.container', 'Container', 'HealthCmd')
    assert.deepEqual(more, [])
    assert.deepEqual(JSON.parse(probe), ['cloudflared', 'tunnel', '--metrics', '127.0.0.1:20241', 'ready'])
    assert.deepEqual(values('cloudflared.container', 'Container', 'HealthOnFailure'), ['kill'])
  })

  test('keeps the full comment block of micro-erp about its health check', () => {
    const comments = read('cloudflared.container')
      .split('\n')
      .filter(line => line.startsWith('#'))
      .join('\n')
    assert.ok(comments.length > 200, 'a short header is not the REF comment block')
    assert.match(comments, /health/i)
  })
})

describe('configuration and data', () => {
  test('each service reads its env files from /etc/fleetbase, the common constants before the secrets', () => {
    assert.deepEqual(values('mysql.container', 'Container', 'EnvironmentFile'), ['/etc/fleetbase/env/mysql.env'])
    assert.deepEqual(values('socket.container', 'Container', 'EnvironmentFile'), ['/etc/fleetbase/env/socket.env'])
    assert.deepEqual(values('cloudflared.container', 'Container', 'EnvironmentFile'), ['/etc/fleetbase/env/cloudflared.env'])
    for (const name of ['application', 'queue', 'scheduler']) assert.deepEqual(values(`${name}.container`, 'Container', 'EnvironmentFile'), API_ENV, name)
  })

  test('the API units share the extensions and storage volumes, and no unit mounts a path of micro-erp', () => {
    for (const name of ['application', 'queue', 'scheduler']) assert.deepEqual(values(`${name}.container`, 'Container', 'Volume').sort(), [...API_VOLUMES].sort(), name)
    for (const name of names) assert.doesNotMatch(read(name), /micro-erp|microerp/i, name)
  })

  test('no unit mounts from the state directory of the stack user', () => {
    for (const name of names) assert.doesNotMatch(code(read(name)), /%h|state\/current|state\/mounted/, name)
  })

  test('the container commands are the ones of the contract', () => {
    assert.deepEqual(values('queue.container', 'Container', 'Exec'), ['php artisan queue:work'])
    assert.deepEqual(values('scheduler.container', 'Container', 'Exec'), ['go-crond --verbose root:./crontab'])
    assert.deepEqual(values('application.container', 'Container', 'Exec'), [], 'the image CMD is kept')
  })
})
