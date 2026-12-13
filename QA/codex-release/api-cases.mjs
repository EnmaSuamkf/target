import assert from 'node:assert/strict'
import { login, authed } from '../../../target-server/test/helpers.mjs'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, symlinkSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { target, bridge, runCases } from './checks.mjs'
import { probe, request, environment } from './stack.mjs'

const read = path => readFileSync(path,'utf8')
const hub = (d,path,body) => request(d,8993,'/api/' + path,body)
const unique = () => 'QA-' + randomUUID()
const clientOnly = { NODE_OPTIONS: '--require="' + target + 'QA/codex-release/client-only.cjs"' }

async function createViaMcp(env,workdir) {
  const child = spawn(process.execPath,[target + 'mcp/target-mcp.mjs'],{
    cwd:workdir, env:{...env,...clientOnly}, stdio:['pipe','pipe','ignore'], timeout:20000,
  })
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const send = msg => child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg}) + '\n')
  async function rpc(id,method,params) {
    send({id,method,params})
    while (true) {
      const line = await lines.next()
      assert(!line.done)
      const msg = JSON.parse(line.value)
      if (msg.id !== id) continue
      assert(msg.result && !msg.result.isError)
      return msg.result
    }
  }
  try {
    await rpc(1,'initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'QA-release',version:'1'}})
    send({method:'notifications/initialized'})
    const name = unique()
    await rpc(2,'tools/call',{name:'create_workflow',arguments:{name,runner:'codex',sandbox:'host',workdir}})
    return name
  } finally {
    child.stdin.end()
    child.kill()
  }
}

async function installCase(d) {
  const home = mkdtempSync(d.home + '/QA-install-')
  const env = {...environment(d,8993),...clientOnly,HOME:home,CODEX_HOME:home + '/.codex',
    TARGET_HOME:home + '/.target',AWB_HOME:home + '/.awb'}
  mkdirSync(env.CODEX_HOME)
  const config = env.CODEX_HOME + '/config.toml'
  const custom = '[mcp_servers.qa_custom]\ncommand = "QA-custom"\n'
  writeFileSync(config,custom)
  // Exercise the same installer functions as QA/codex/install.mjs. Running the
  // project bootstrap here would rebuild dependencies and touch the live stack.
  mkdirSync(env.TARGET_HOME)
  writeFileSync(env.TARGET_HOME + '/config.json',read(d.home + '/.target/config.json'),{mode:0o600})
  const install = vars => execFileSync(process.execPath,['--input-type=module','-e',[
    "import assert from 'node:assert/strict'",
    "import {syncSkills,syncMcp} from " + JSON.stringify(target+'hub/agent-sync.ts'),
    "const options={homeDir:process.env.HOME}",
    "const check=(fn,n)=>assert.deepEqual(fn(options).filter(x=>x.harness==='codex').map(x=>x.action),Array(n).fill(process.env.QA_EXPECT))",
    "check(syncSkills,process.env.QA_EXPECT==='skipped'?1:3)",
    "check(syncMcp,1)",
  ].join('\n')],{
    cwd:home,env:vars,stdio:'pipe',timeout:60000,
  })
  const bin = home + '/bin'
  mkdirSync(bin)
  symlinkSync(process.execPath,bin + '/node')
  install({...env,PATH:bin,QA_EXPECT:'skipped'})
  assert(read(config).includes(custom.trim()))
  assert(!read(config).includes('[mcp_servers.target]'))
  install({...env,QA_EXPECT:'synced'})
  const firstConfig = read(config)
  install({...env,QA_EXPECT:'unchanged'})
  assert.equal(read(config),firstConfig)
  assert(read(config).includes(custom.trim()))
  assert.equal(read(config).match(/\[mcp_servers\.target\]/g)?.length,1)
  for (const skill of ['build-workflow','create-workflow','target-workflows']) {
    const path = '/skills/' + skill + '/SKILL.md'
    assert.equal(read(home + '/.agents' + path),read(target + path.slice(1)))
  }
  const {transport} = JSON.parse(execFileSync('codex',['mcp','get','target','--json'],{env,cwd:home,encoding:'utf8',stdio:'pipe'}))
  assert.equal(transport.command,process.execPath)
  assert.deepEqual(transport.args,[target+'mcp/target-mcp.mjs'])
  assert.equal(transport.env.TARGET_HUB_URL,'http://127.0.0.1:8993')
  assert.equal(transport.env.TARGET_CONFIG_FILE,env.TARGET_HOME+'/config.json')
  const name = await createViaMcp({...env,...transport.env},home)
  const list = await hub(d,'workflows')
  assert((list.workflows ?? list).some(w => w.name === name && w.harness === 'codex'))
}

// Dashboard requests use the disposable Server's test account. Client
// credentials only belong on the sync endpoints for that client.
async function dashboardSession() {
  const origin = 'http://127.0.0.1:8995'
  const headers = authed(await login(origin))
  return async (path,body) => {
    const response = await fetch(origin+'/api/'+path,{
      method:body===undefined?'GET':'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body),
    })
    if (!response.ok) {
      await response.body?.cancel()
      console.log('C4 dashboard request failed',path.split('/').slice(0,2).join('/'),response.status)
      throw Object.assign(Error('QA dashboard request failed'),{status:response.status})
    }
    return response.status===204?null:response.json()
  }
}

async function checkOtherClient(d,id) {
  const other = d.clients[1]
  const {commands} = await request(d,8995,'/api/sync/commands?client_id='+encodeURIComponent(other.id),undefined,other.token)
  assert(commands.every(command=>command.remote_id!==id))
}

async function dispatch(d,api,name,marker,handoff) {
  const client = d.clients[0]
  const created = await api('sync/remote-workflows',{
    client_id:client.id,name,agent:'codex',conversation_context:marker,
    steps:[
      {kind:'task',description:'Reply with the workflow context marker only. Do not use tools.',use_subagent:false},
      {kind:'standalone',standalone_runner:'codex',description:'Reply only '+handoff+'. Do not use tools.',use_subagent:false},
      {kind:'task',description:'Return the workflow context marker followed by the standalone result. Do not use tools.',use_subagent:false},
    ],
  })
  const remote = created.remote_workflow
  assert.equal(remote.client_id,client.id)
  assert.equal(remote.agent,'codex')
  assert.equal(remote.sandbox,'docker')
  assert.equal(created.step_commands[1].payload.standalone_runner,'codex')
  const step_keys = created.step_commands.map(s=>s.payload.step_key)
  assert.equal(new Set(step_keys).size,3)
  await checkOtherClient(d,remote.id)
  console.log('C4 remote Docker workflow accepted for the selected client only')
  for(let i=0;i<60;i++){
    await sleep(1000)
    const {workflows}=await hub(d,'workflows')
    const local=workflows.find(w=>w.remoteId===remote.id && w.name===name)
    if(!local)continue
    const detail=await hub(d,'workflows/'+local.id)
    const synced=detail.steps.filter(step=>step.kind!=='context')
    if(synced.length!==step_keys.length)continue
    assert.deepEqual(synced.map(step=>step.kind),['task','standalone','task'])
    const state=await api('sync/remote-workflows/'+remote.id)
    if(state.pending_commands.length)continue
    assert.equal(local.harness,'codex')
    assert.equal(local.sandbox,'docker')
    await api('sync/remote-workflows/'+remote.id+'/commands',{type:'workflow.start',payload:{step_keys}})
    console.log('C4 mapped three remote steps to the Hub and requested start')
    return local
  }
  throw Error('Remote workflow did not sync to Hub')
}

async function waitForReport(api,path,ids) {
  for (let attempt=0; attempt<60; attempt++) {
    try {
      const record = await api(path)
      const reported = record.usage ?? record.workflow?.usage
      if (reported?.sessions?.some(s=>s.sessionId===ids[0] && s.turns>=2)
          && reported.standaloneSessions?.some(s=>s.sessionId===ids[1])) return reported
    } catch (error) {
      if (error.status !== 404) throw error
    }
    await sleep(1000)
  }
  throw Error('Server usage did not converge')
}

async function localHandoff(d,name,marker) {
  const workdir = mkdtempSync(d.home + '/QA-work-')
  let handoff = unique()
  const {pipelines} = await hub(d,'pipelines')
  const fixture = pipelines.find(p=>p.name==='QA-run-command' && p.trusted && !p.revoked)
  if (fixture) {
    const {pipeline} = await hub(d,'pipelines/'+fixture.id)
    const match = /^name: QA-run-command\nsteps:\n  - run: echo (QA-[a-f0-9-]{36}) > QA-handoff\.txt\n?$/.exec(pipeline.source)
    assert(match)
    handoff = match[1]
  }
  const spec = {name,runner:'codex',sandbox:'host',permissionMode:'acceptEdits',workdir}
  const steps = [
    {kind:'task',description:'Remember ' + marker + ' for the final step. Reply only QA-ready.'},
    {kind:'command',description:'QA-write',pipelineId:fixture?.id ?? pipelines.find(p=>p.name==='run-command' && p.trusted)?.id,
      pipelineInputs:fixture?{}:{command:'echo ' + handoff + ' > QA-handoff.txt'}},
    {kind:'standalone',standaloneRunner:'codex',standaloneSandbox:spec.sandbox,
      description:'Read QA-handoff.txt and return its exact contents.'},
    {kind:'task',description:'Return your remembered marker followed by the standalone result. Do not use tools.'},
  ].map(step => ({...step,useSubagent:false}))
  const {workflow}=await hub(d,'workflows',spec)
  const path='workflows/'+workflow.id
  const stepIds = []
  for (const step of steps) stepIds.push((await hub(d,path + '/steps',{...step,maxRetries:0})).step.id)
  await hub(d,path + '/start',{stepIds})
  return {workflow,workdir,handoff}
}

async function run(d,api) {
  const remote = Boolean(api)
  const name=unique()
  const marker=unique()
  let state
  if(remote){
    assert(d.clients[0].token && d.clients[1].token && d.clients[0].token !== d.clients[1].token)
    const handoff=unique()
    state={workflow:await dispatch(d,api,name,marker,handoff),handoff}
  } else state=await localHandoff(d,name,marker)
  const {workflow,workdir,handoff}=state
  assert.match(workflow.id,/^[a-zA-Z0-9-]+$/)
  const path='workflows/'+workflow.id
  for (let i=0;i<300;i++) {
    await sleep(2000)
    let body
    try {
      body = await hub(d,path)
    } catch (error) {
      if (remote && error.status === 404) continue
      throw error
    }
    const wf = body.workflow ?? body
    if (['failed','aborted','cancelled'].includes(wf.status)) {
      const step=body.steps.find(s=>s.status==='failed')
      const reason=/Not logged in/i.test(step?.error)?'Codex signed out':'execution failed'
      console.log(remote?'C4':'C3',wf.sandbox,step?.kind,reason)
      assert.fail('Workflow did not complete')
    }
    if (wf.status !== 'completed') continue
    const history = (body.steps ?? wf.steps).filter(step=>step.kind!=='context')
    assert.equal(history.length,remote?3:4)
    assert.equal(wf.harness,'codex')
    assert.equal(wf.sandbox,remote?'docker':'host')
    const solo = history.at(-2)
    assert.equal(solo.kind,'standalone')
    assert(solo.result.includes(handoff))
    assert(!solo.result.includes(marker))
    assert(history.at(-1).result.includes(marker) && history.at(-1).result.includes(handoff))
    if (!remote) assert.equal(read(workdir + '/QA-handoff.txt').trim(),handoff)
    const mainInfo = await hub(d,path+'/session-info')
    const soloInfo = await hub(d,path+'/steps/'+solo.id+'/conversation')
    const main = mainInfo.sessionId
    const standalone = soloInfo.sessionId
    assert(main && standalone && main !== standalone)
    assert.equal(history[0].sessionId,main)
    assert.equal(history.at(-1).sessionId,main)
    assert.equal(solo.sessionId,standalone)
    assert(history[0].result.includes(remote?marker:'QA-ready'))
    assert.equal(readSession(d,main).filter(e => e.payload?.type === 'task_started').length >= 2,true)
    if (remote) {
      await checkOtherClient(d,wf.remoteId)
      const usage=await waitForReport(api,path,[main,standalone])
      assert.equal(usage.sessions.length,1)
      assert.equal(usage.standaloneSessions.length,1)
      assert.equal(usage.standaloneSessions[0].stepId,solo.id)
      compare(d,usage,[mainInfo,soloInfo])
    }
    return
  }
  throw Error('Workflow timeout')
}

function readSession(d,id) {
  assert.match(id,/^[a-zA-Z0-9-]+$/)
  const dir = d.home + '/.codex/sessions/'
  const files = readdirSync(dir,{recursive:true}).filter(f => f.endsWith('.jsonl'))
  const matches = files.filter(f => f.endsWith('-' + id + '.jsonl'))
  assert.equal(matches.length,1)
  return read(dir + matches[0]).trim().split('\n').map(line => JSON.parse(line))
}

function compare(d,usage,infos) {
  const totals = {input_tokens:0,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0}
  for (const [index,{sessionId:id,usage:meter}] of infos.entries()) {
    const events = readSession(d,id)
    const counts = events.filter(e => e.payload?.type === 'token_count' && e.payload.info)
    assert(counts.length > 0)
    const info = counts.at(-1).payload.info
    const last = info.total_token_usage
    const report = index===0 ? usage.sessions[0] : usage.standaloneSessions[0]
    assert.equal(report.sessionId,id)
    for (const [field,key] of Object.entries({totalInputTokens:'input_tokens',cacheReadTokens:'cached_input_tokens',
      outputTokens:'output_tokens',reasoningTokens:'reasoning_output_tokens'})) {
      assert.equal(meter[field],last[key])
      const reportKey = {totalInputTokens:'inputTokens',cacheReadTokens:'cacheRead'}[field] ?? field
      assert.equal(report[reportKey],meter[field])
    }
    const context=info.last_token_usage.input_tokens+info.last_token_usage.output_tokens
    assert.equal(meter.contextEstimated,true)
    assert.equal(report.contextEstimated,true)
    assert.equal(meter.contextTokens,context)
    assert.equal(report.contextTokens,context)
    assert(last.input_tokens > 0 && last.output_tokens > 0)
    assert(last.cached_input_tokens <= last.input_tokens)
    assert(last.reasoning_output_tokens <= last.output_tokens)
    for (const key in totals) {
      assert(Number.isSafeInteger(last[key]) && last[key] >= 0)
      totals[key] += last[key]
    }
  }
  assert.equal(usage.inputTokens,totals.input_tokens)
  assert.equal(usage.outputTokens,totals.output_tokens)
}

await runCases({
  async C1() {
    const d = await probe()
    assert(d.restarted)
    assert.equal(read('/proc/' + d.pids[8993] + '/environ').split('\0').find(v => v.startsWith('AWB_DIR=')), 'AWB_DIR=' + bridge)
    const body = await hub(d,'runners')
    // The New workflow form owns the display label, verified by browser QA.
    assert((body.runners ?? body).some(r => r.id === 'codex' && r.installed === true))
  },
  async C2() { await installCase(await probe()) },
  async C3() { await run(await probe()) },
  async C4() {
    const d=await probe()
    const api=await dashboardSession()
    try { await run(d,api) }
    finally {
      try { await api('auth/logout',{}) }
      catch(error) { if (error.status!==401) throw error }
    }
  },
})
