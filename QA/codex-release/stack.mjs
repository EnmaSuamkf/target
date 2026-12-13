import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, lstatSync, renameSync, rmSync, readdirSync, readlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { target, bridge, server, checkBranches } from './checks.mjs'

const root = '/tmp/QA-codex-release-' + process.getuid() + '-' +
  createHash('sha256').update(target).digest('hex').slice(0,16)
const state = root + '/state.json'
const host = '127.0.0.1'
const services = [
  [8995, server, 'server.mjs'],
  [8994, bridge, 'broker/daemon.ts'],
  [8993, target, 'hub/daemon.ts'],
]
export const base = port => {
  assert(services.some(([p]) => p === port))
  return 'http://' + host + ':' + port
}
function load() {
  const stat = lstatSync(root)
  assert(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077))
  const data = JSON.parse(readFileSync(state, 'utf8'))
  assert.match(data.id, /^[a-f0-9-]{36}$/)
  assert.equal(data.home, root + '/QA-' + data.id)
  assert.equal(data.checkout, target)
  const homeStat = lstatSync(data.home,{throwIfNoEntry:false})
  if (homeStat) {
    assert(homeStat.isDirectory() && homeStat.uid === process.getuid())
    assert.equal(readFileSync(data.home + '/.qa-owner','utf8'),data.id)
  }
  return data
}
function save(data) {
  writeFileSync(state + '.new', JSON.stringify(data), { mode: 0o600 })
  renameSync(state + '.new', state)
}
export function environment(data, port) {
  const { home, id } = data
  return {
    PATH: process.env.PATH, HOME: home, TMPDIR: home, QA_RELEASE_ID: id,
    TARGET_HOME: home + '/.target', CODEX_HOME: home + '/.codex',
    AWB_HOME: home + '/.awb', AWB_DIR: bridge, TARGET_SERVER_DB: home + '/server.sqlite',
    HOST: host, PORT: String(port), TARGET_PORT: '8993', AWB_PORT: '8994',
    TARGET_HOST: host, AWB_HOST: host, TARGET_SERVER_HOST: host, TARGET_SERVER_PORT: '8995',
    TARGET_SERVER_URL: base(8995), TARGET_URL: base(8993), AWB_URL: base(8994),
    TARGET_MAIL_TRANSPORT: 'file', TARGET_SERVER_MAIL_MODE: 'file', TARGET_SERVER_MAIL_DIR: home + '/mail',
    ...(port === 8993 && {
      TARGET_INSTANCE_ID: data.clients[0].id,
      TARGET_SYNC_URL: base(8995), TARGET_SYNC_TOKEN: data.clients[0].token,
      TARGET_SYNC_ENABLED: 'true', TARGET_SYNC_INTERVAL_MS: '5000',
      TARGET_REPORT_URL: base(8995) + '/ingest', TARGET_REPORT_ENABLED: 'true',
      TARGET_REPORT_INTERVAL_MS: '1000',
    }),
    TARGET_ADMIN_TOKEN: data.admin, TARGET_SERVER_ADMIN_TOKEN: data.admin,
    TARGET_NOTIFICATIONS: 'off', TARGET_TELEMETRY: '0',
  }
}
function owned(data, pid) {
  assert(Number.isSafeInteger(pid) && pid > 1)
  try {
    return readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0').includes('QA_RELEASE_ID=' + data.id)
  } catch (e) {
    if (['ENOENT','ESRCH'].includes(e.code)) return false
    throw e
  }
}
function listener(data, port) {
  const pid = data.pids[port]
  assert(owned(data, pid))
  const dir = '/proc/' + pid + '/fd/'
  const sockets = new Set(readdirSync(dir).map(fd => {
    try { return readlinkSync(dir + fd) } catch { return '' }
  }))
  const rows = ['tcp','tcp6'].flatMap(table => readFileSync('/proc/net/' + table,'utf8')
    .trim().split('\n').slice(1).map(line => line.trim().split(/\s+/)))
    .filter(row => row[3] === '0A' && parseInt(row[1].split(':')[1],16) === port)
  assert.equal(rows.length, 1)
  assert(rows[0][1].startsWith('0100007F:'))
  assert(sockets.has('socket:[' + rows[0][9] + ']'))
}
export async function request(data, port, path, body, token = data.admin) {
  listener(data, port)
  assert(path.startsWith('/api/'))
  const res = await fetch(base(port) + path, {
    redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw Object.assign(new Error('QA request failed'), { status:res.status })
  }
  return res.status === 204 ? null : res.json()
}
async function ready(data, port) {
  listener(data, port)
  if (port === 8993) {
    const body = await request(data, port, '/api/runners')
    assert((body.runners ?? body).some(r => r.id === 'codex'))
    return
  }
  for (const path of ['/health','/api/health','/']) {
    const res = await fetch(base(port) + path, { redirect: 'error', signal: AbortSignal.timeout(2000) })
    await res.body?.cancel()
    if (res.ok) return
  }
  throw Error('Health check failed')
}
export async function probe() {
  checkBranches()
  const data = load()
  assert.equal(data.clients.length,2)
  assert.notEqual(data.clients[0].id,data.clients[1].id)
  assert(data.restarted)
  for (const [port] of services) await ready(data, port)
  console.info('QA verified owned loopback listeners: Hub 8993, Bridge 8994, Server 8995; two distinct clients; Hub restarted')
  return data
}
async function terminate(data, port) {
  const pid = data.pids[port]
  if (!pid || !owned(data,pid)) return
  process.kill(pid, 'SIGTERM')
  for (let i=0; i<100 && owned(data,pid); i++) await sleep(100)
  assert(!owned(data,pid))
}
async function stop() {
  if (!lstatSync(root,{throwIfNoEntry:false})) return
  const data = load()
  for (const [port] of [...services].reverse()) await terminate(data,port)
  rmSync(data.home,{recursive:true,force:true})
  rmSync(state)
  // Never recursively delete the fixed parent.
  const { rmdirSync } = await import('node:fs')
  rmdirSync(root)
}
async function launch(data,[port,cwd,entry]) {
  console.info('QA launch port=%d', port)
  const child = spawn(process.execPath,['--require',target + 'QA/codex-release/loopback.cjs',entry],{
    cwd, detached:true, stdio:'ignore', env:environment(data,port),
  })
  child.on('error', () => {})
  assert(child.pid)
  data.pids[port] = child.pid
  save(data)
  child.unref()
  for (let i=0; i<100; i++) {
    await sleep(200)
    if (!owned(data,child.pid)) {
      console.error('QA service lost ownership or exited port=%d exit=%s',port,child.exitCode ?? 'unknown')
      throw Error('QA service unavailable')
    }
    try { await ready(data,port); return } catch {}
  }
  throw Error('Service unavailable')
}
async function start() {
  console.info('QA start: checking repository branches')
  checkBranches()
  console.info('QA start: branch checks passed')
  if (lstatSync(root,{throwIfNoEntry:false})) {
    const previous = load()
    // A transient HTTP failure must not tear down a live test run.
    if (previous.restarted && services.every(([port]) => owned(previous,previous.pids[port]))) {
      await probe()
      return
    }
    await stop()
  }
  for (const [port] of services) await new Promise((resolve,reject) => {
    const socket = createServer().once('error', reject)
    socket.listen(port,host,() => socket.close(resolve))
  })
  mkdirSync(root,{mode:0o700})
  const id = randomUUID()
  const data = {id, checkout:target, home:root + '/QA-' + id, admin:randomUUID(), pids:{}, clients:[]}
  save(data)
  try {
    mkdirSync(data.home,{mode:0o700})
    writeFileSync(data.home + '/.qa-owner',id,{flag:'wx',mode:0o600})
    for (const dir of ['/work','/.target','/.awb','/.codex','/mail']) mkdirSync(data.home + dir,{mode:0o700})
    const config = (file, values) => writeFileSync(data.home + file, JSON.stringify(values),
      { flag:'wx', mode:0o600 })
    config('/.awb/hooks.json', {host, port:8994, hooks:{}})
    config('/.target/config.json', {host, port:8993, adminToken:data.admin})
    await launch(data,services[0])
    for (const name of ['QA-Alpha','QA-Beta']) {
      const result = await request(data,8995,'/api/sync/register',{name,instance_id:randomUUID()})
      assert(result.client_id && result.client_token)
      data.clients.push({id:result.client_id,token:result.client_token})
      save(data)
    }
    await launch(data,services[1])
    await launch(data,services[2])
    await terminate(data,8993)
    await launch(data,services[2])
    data.restarted = true
    save(data)
    await probe()
  } catch (err) {
    await stop()
    throw err
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const action = process.argv[2]
  // Serialize all three actions without opening an IPC listener. The parent
  // keeps the locked directory description until close or process exit.
  let lock
  try {
    assert(['start','probe','stop'].includes(action))
    const { open } = await import('node:fs/promises')
    const { spawnSync } = await import('node:child_process')
    lock = await open(new URL('.', import.meta.url), 'r')
    const result = spawnSync('flock', ['-n', '-E', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', lock.fd]
    })
    if (result.error) throw result.error
    if (result.status !== 0) {
      console.error(result.status === 75 ? 'QA stack already locked' : 'QA stack lock failed')
      throw new Error('QA lock unavailable')
    }
    await ({start,probe,stop})[action]()
    console.log('QA stack ' + action + ' passed')
} catch (failure) {
  // Keep subprocess messages, paths, URLs and environment values out of the log.
  const action = ['start', 'probe', 'stop'].find(value => value === process.argv[2]) ?? 'dispatch'
  const codes = ['EADDRINUSE', 'EACCES', 'ENOENT', 'ECONNREFUSED', 'ETIMEDOUT', 'EPERM', 'EEXIST']
  const denied = [failure, failure?.cause].find(err => err?.code === 'EACCES')
  const code = denied?.code ?? [failure?.code, failure?.cause?.code].find(value => codes.includes(value))
  if (denied) {
    const operations = ['access', 'open', 'mkdir', 'stat', 'lstat', 'scandir', 'realpath',
      'readlink', 'unlink', 'rename', 'rmdir', 'chmod', 'mkdtemp', 'copyfile', 'symlink',
      'listen', 'bind', 'connect', 'spawn', 'spawnSync', 'kill']
    const op = String(denied.syscall ?? '').split(' ')[0]
    const file = typeof denied.path === 'string' ? denied.path : ''
    const areas = [['target-home', process.env.TARGET_HOME], ['bridge-home', process.env.AWB_HOME],
      ['checkout', process.cwd()], ['temporary', process.env.TMPDIR], ['temporary', '/tmp'],
      ['home', process.env.HOME]]
    const area = areas.find(([, dir]) => dir && (file === dir || file.startsWith(dir + '/')))?.[0]
    const port = [8993, 8994, 8995].find(value => value === denied.port)
    if (op === 'listen') {
      // Only classify the endpoint. IPC names and arbitrary addresses stay private.
      const address = typeof denied.address === 'string' ? denied.address : ''
      const binding = address.startsWith('\0') ? 'abstract-ipc'
        : address.startsWith('/') ? 'filesystem-ipc'
        : ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) ? 'loopback'
        : ['0.0.0.0', '::'].includes(address) ? 'wildcard' : 'unknown'
      const role = port ? 'qa-service' : denied.port === 0 ? 'ephemeral'
        : Number.isInteger(denied.port) && denied.port > 0 ? 'other-fixed' : 'unspecified'
      console.error('QA listen denied binding=%s port-class=%s', binding, role)
    }
    console.error('QA permission denied operation=%s area=%s port=%s',
      operations.includes(op) ? op : 'unknown', area ?? (file ? 'other' : 'none'), port ?? 'none')
  }
  const frames = String(failure?.stack ?? '').split('\n').slice(1)
    .filter(line => /^\s*at /.test(line) && line.includes(import.meta.url + ':'))
    .map(line => {
      const location = line.match(/\/stack\.mjs:(\d+):\d+\)?$/)?.[1]
      const phase = line.match(/^\s*at (?:async )?(checkBranches|start|stop|probe|health|waitForHealth|waitForPort|checkPorts|spawnService|readState|writeState|ready) \(/)?.[1]
      return location && (phase ?? 'stack') + ':' + location
    }).filter(Boolean).slice(0, 5)
  console.error('QA action=%s code=%s frames=%s', action, code ?? 'unknown', frames.join(' <- ') || 'unavailable')
    console.error('QA stack failed. Check branches, service configuration and loopback ports.')
    process.exitCode = 1
  } finally {
    await lock?.close()
  }
}
