import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFile, rename } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export const target = fileURLToPath(new URL('../../', import.meta.url))
export const bridge = fileURLToPath(new URL('../../../agent-webhook-bridge/', import.meta.url))
export const server = fileURLToPath(new URL('../../../target-server/', import.meta.url))

export function checkBranches() {
  for (const cwd of [target, bridge, server]) {
    const ref = execFileSync('git', ['symbolic-ref', '--quiet', 'HEAD'], {
      cwd, env: { PATH: process.env.PATH }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
    assert.equal(ref.trim(), 'refs/heads/feat/codex-integration')
  }
}

// Keep raw responses, CLI output and exception messages out of release artifacts.
export async function runCases(cases) {
  const ids = ['C1', 'C2', 'C3', 'C4']
  const results = { planned: ids.length, executed: 0, passed: 0, failed: 0, cases: [] }
  const output = new URL('./api-results.json', import.meta.url)
  const temp = new URL('./api-results.' + randomUUID() + '.tmp', import.meta.url)
  async function save() {
    await writeFile(temp, JSON.stringify(results, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temp, output)
  }
  await save()
  for (const id of ids) {
    results.executed++
    try {
      assert.equal(typeof cases[id], 'function')
      const outcome = await cases[id]()
      assert(outcome === undefined || outcome === true)
      results.passed++
      results.cases.push({ id, passed: true })
    } catch (error) {
      process.exitCode = 1
      results.failed++
      const category = ['ERR_ASSERTION','ENOENT','ETIMEDOUT','ECONNREFUSED'].includes(error?.code)
        ? error.code : 'CASE_FAILED'
      results.cases.push({ id, passed: false, category })
    }
    await save()
  }
  console.log(JSON.stringify(results))
  return results
}
