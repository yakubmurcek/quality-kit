// @ts-check
/**
 * `qk canaries`: proof that every check still turns red on the thing it exists to catch.
 *
 * quality/canaries/*.json in the repo list known-bad changes, each with the command that must fail on it and the text
 * that must appear (so a check that breaks for another reason does not count). Each runs in a throwaway git worktree
 * of HEAD, never in the checkout itself; node_modules is borrowed from the checkout.
 *
 *   local   qk canaries <repo> [--only name] [--json out.json]
 *   remote  qk canaries <repo> --remote --base <branch> [--only name]
 *           pushes each canary as a draft PR, waits for CI, records which checks went red, closes the PR.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * @typedef {{
 *   name: string, check: string, file: string, expect: string, run?: string, remote?: string,
 *   append?: string, create?: string, replace?: [string, string], deleteLine?: string, secret?: boolean,
 *   forgetKnown?: boolean
 * }} Canary
 */

/** Makes the canary's one bad change in the tree. Pure apart from the file it edits. @param {string} tree @param {Canary} c */
export function plant(tree, c) {
  const path = join(tree, c.file)
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  let next
  if (c.create !== undefined) next = c.create
  else if (c.append !== undefined) next = text + c.append
  else if (c.replace) {
    const [old, neu] = c.replace
    if (!text.includes(old)) throw new Error(`${c.file} no longer holds the text the canary changes: ${old}`)
    next = text.replace(old, neu)
  } else if (c.deleteLine !== undefined) {
    const lines = text.split('\n')
    const i = lines.findIndex((l) => new RegExp(c.deleteLine ?? '').test(l))
    if (i < 0) throw new Error(`${c.file}: no line matches ${c.deleteLine}`)
    lines.splice(i, 1)
    next = lines.join('\n')
  } else if (c.forgetKnown) {
    // Drops one recorded vulnerability and keeps the count right, so the scan must report it as new.
    const lines = text.split('\n')
    const i = lines.findIndex((l) => l.trim() && !l.startsWith('#'))
    if (i < 0) throw new Error(`${c.file} records no vulnerability to forget`)
    lines.splice(i, 1)
    next = lines.join('\n').replace(/^# count: (\d+)$/m, (_, n) => `# count: ${Number(n) - 1}`)
  } else if (c.secret) {
    // Made up at run time, so no secret-shaped string sits in the repo.
    next = `${text}\nexport const GITHUB_TOKEN = 'ghp_${randomBytes(18).toString('hex')}'\n`
  } else throw new Error(`canary ${c.name} has no change (append, create, replace, deleteLine, forgetKnown or secret)`)
  execFileSync('mkdir', ['-p', dirname(path)])
  writeFileSync(path, next)
}

/** @param {string[]} args @param {string} cwd */
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** @param {string} repo @param {string} tree */
const drop = (repo, tree) => {
  spawnSync('git', ['worktree', 'remove', '--force', tree], { cwd: repo })
}

/** @param {string} repo @param {Canary} c */
function worktree(repo, c) {
  const tree = mkdtempSync(join(dirname(repo), `.qk-canary-${c.name.replace(/\W+/g, '-')}-`))
  rmSync(tree, { recursive: true })
  git(['worktree', 'add', '-q', '--detach', tree, 'HEAD'], repo)
  for (const borrowed of ['node_modules', '.tools'])
    if (existsSync(join(repo, borrowed))) symlinkSync(join(repo, borrowed), join(tree, borrowed))
  try {
    plant(tree, c)
    // Only the planted file: the borrowed folders may not be ignored in every repo.
    git(['add', '-A', '--', c.file], tree)
    git(['-c', 'user.name=canary', '-c', 'user.email=canary@localhost', 'commit', '-qm', `canary: ${c.name}`, '--no-verify'], tree)
  } catch (e) {
    drop(repo, tree)
    throw e
  }
  return tree
}


/** @param {string} repo @param {Canary} c */
export function runLocal(repo, c) {
  const started = Date.now()
  if (!c.run) return { name: c.name, check: c.check, caught: false, result: 'no local command', seconds: 0 }
  const tree = worktree(repo, c)
  try {
    const r = spawnSync('bash', ['-c', c.run], {
      cwd: tree,
      encoding: 'utf8',
      env: { ...process.env, CHECK_BASE: 'HEAD~1', CI: '' },
      timeout: 20 * 60_000,
      maxBuffer: 64 << 20,
    })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    const failed = r.status !== 0
    const said = new RegExp(c.expect).test(out)
    const result = failed && said ? 'caught' : failed ? `failed without "${c.expect}"` : 'stayed green'
    return { name: c.name, check: c.check, caught: failed && said, result, seconds: Math.round((Date.now() - started) / 1000), tail: failed && said ? '' : out.slice(-1500) }
  } finally {
    drop(repo, tree)
  }
}

/** Blocks this one-shot CLI while CI runs. @param {number} ms */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** @typedef {{name: string, bucket: 'pass' | 'fail' | 'pending', link: string}} CheckRun */

/** GitHub's check-runs reply as pass / fail / pending. @param {string | undefined} json @returns {CheckRun[]} */
export function parseCheckRuns(json) {
  /** @type {{check_runs?: {name: string, status: string, conclusion: string | null, html_url: string}[]}} */
  let reply
  try {
    reply = JSON.parse(json || '{}')
  } catch {
    return []
  }
  return (reply.check_runs ?? []).map((r) => ({
    name: r.name,
    bucket: r.status !== 'completed' ? 'pending' : ['success', 'neutral', 'skipped'].includes(r.conclusion ?? '') ? 'pass' : 'fail',
    link: r.html_url,
  }))
}

/**
 * Done waiting: the job the canary must turn red has finished (no need to wait for slow unrelated ones). A job that
 * never shows up (wrong name, workflow skipped) ends the wait only after `patient` is over and everything else is done.
 * @param {CheckRun[]} checks @param {RegExp} want @param {boolean} patient
 */
export function settled(checks, want, patient = false) {
  const target = checks.filter((x) => want.test(x.name))
  if (target.length) return target.every((x) => x.bucket !== 'pending')
  return patient && checks.length > 0 && checks.every((x) => x.bucket !== 'pending')
}

/** @param {string} repo @param {Canary} c @param {string} base */
export function runRemote(repo, c, base) {
  const started = Date.now()
  const tree = worktree(repo, c)
  // Dated and unique, so two runs on the same day (two branches of one repo) never push over each other.
  const branch = `canary/${c.name.replace(/\W+/g, '-')}-${new Date().toISOString().slice(0, 10)}-${randomBytes(3).toString('hex')}`
  const gh = (/** @type {string[]} */ args) => execFileSync('gh', args, { cwd: tree, encoding: 'utf8' }).trim()
  /** @type {string | undefined} */
  let url
  let closed = false
  try {
    // QK_PUSH_REMOTE: another remote or URL, e.g. SSH when the HTTPS token may not change workflow files.
    git(['push', '-q', '--force', process.env.QK_PUSH_REMOTE || 'origin', `HEAD:refs/heads/${branch}`], tree)
    const body = `A planted bad change (quality kit canary: ${c.name}). The check "${c.check}" must turn red. Closed automatically.`
    url = gh(['pr', 'create', '--draft', '--base', base, '--head', branch, '--title', `test(canary): ${c.name}, planted, closes itself`, '--body', body])
    // Check runs of the pushed commit through the REST API (works on every gh version; `gh pr checks --json` does not).
    const sha = git(['rev-parse', 'HEAD'], tree).trim()
    const want = new RegExp(c.remote ?? c.check)
    /** @type {CheckRun[]} */
    let checks = []
    let done = false
    for (let i = 0; i < 120 && !done; i++) {
      sleep(30_000)
      const r = spawnSync('gh', ['api', `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`], { cwd: tree, encoding: 'utf8' })
      checks = parseCheckRuns(r.stdout)
      done = settled(checks, want, i >= 40)
    }
    const red = checks.filter((x) => x.bucket === 'fail')
    // Caught only when the job that must turn red did, and its log says what the canary expects (not a red for
    // another reason, such as the planted text failing the formatter first).
    const said = new RegExp(c.expect)
    const caught = red.some((x) => {
      if (!want.test(x.name)) return false
      const job = /\/job\/(\d+)/.exec(x.link)?.[1]
      if (!job) return false
      const log = spawnSync('gh', ['api', `repos/{owner}/{repo}/actions/jobs/${job}/logs`], { cwd: tree, encoding: 'utf8', maxBuffer: 64 << 20 })
      return said.test(log.stdout ?? '')
    })
    gh(['pr', 'close', url, '--delete-branch', '--comment', `Canary ${caught ? 'caught' : 'NOT caught'}: red checks ${red.map((x) => x.name).join(', ') || 'none'}.`])
    closed = true
    return {
      name: c.name,
      check: c.check,
      caught,
      result: caught ? 'caught in CI' : !done ? 'CI did not finish within an hour' : `CI red on: ${red.map((x) => x.name).join(', ') || 'nothing'}`,
      seconds: Math.round((Date.now() - started) / 1000),
      pr: url,
      red: red.map((x) => ({ name: x.name, link: x.link })),
    }
  } finally {
    // Never leave a planted change behind: close its PR, or delete the pushed branch when no PR was made.
    if (!closed) {
      if (url) spawnSync('gh', ['pr', 'close', url, '--delete-branch'], { cwd: tree })
      else spawnSync('git', ['push', '-q', process.env.QK_PUSH_REMOTE || 'origin', '--delete', branch], { cwd: tree })
    }
    drop(repo, tree)
  }
}

/**
 * @param {string} repo
 * @param {{only?: string, remote?: boolean, base?: string, json?: string, log?: (s: string) => void}} opts
 */
export function canaries(repo, opts) {
  const log = opts.log ?? console.log
  const dir = join(repo, 'quality/canaries')
  /** @type {Canary[]} */
  const list = readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')).canaries ?? [])
  const picked = list.filter((c) => !opts.only || c.name === opts.only)
  if (!picked.length) throw new Error(`no canary named ${opts.only}`)
  const results = []
  for (const c of picked) {
    let r
    try {
      r = opts.remote ? runRemote(repo, c, opts.base ?? 'main') : runLocal(repo, c)
    } catch (e) {
      // A canary that no longer fits the repo (its text moved, nothing to forget) is a result, not the end of the run.
      r = { name: c.name, check: c.check, caught: false, result: `canary broken: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`, seconds: 0 }
    }
    log(`${r.caught ? '✓' : '✗'} ${c.name} → ${c.check}: ${r.result} (${r.seconds}s)`)
    results.push(r)
  }
  if (opts.json) {
    const old = existsSync(opts.json) ? JSON.parse(readFileSync(opts.json, 'utf8')).results ?? [] : []
    const merged = new Map([...old, ...results].map((r) => [r.name, r]))
    writeFileSync(opts.json, `${JSON.stringify({ at: Date.now() / 1000, results: [...merged.values()] }, null, 1)}\n`)
  }
  return results
}
