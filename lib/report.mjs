// @ts-check
/**
 * `qk report`: one table, every check the standard asks for, one column per repository.
 * Built only from files: each repo's quality/checks/*.json (which tool holds each concern, when it runs) and its last
 * canary results (which checks were proven red by a planted bad change). Nothing in it is an opinion.
 *
 *   qk report <name>=<repo>[:<canaries.json>] ... > report.md
 * A repo without quality/checks/ is read from its package.json and workflows: what a team's repo has today.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { detect } from './detect.mjs'
import { existingChecks } from './init.mjs'

/** The standard: every concern a senior team's repo covers, in reading order. */
/** @type {[area: string, id: string, label: string][]} */
export const STANDARD = [
  ['Code', 'types', 'Type errors'],
  ['Code', 'lint', 'Lint'],
  ['Code', 'format', 'Formatting'],
  ['Code', 'dead-code', 'Unused files, exports, dependencies'],
  ['Code', 'copy-paste', 'Copy-paste'],
  ['Code', 'ratchet', 'Old code may not get worse (ratchet)'],
  ['Code', 'not-loosened', 'Checks not loosened (skips, suppressions, configs)'],
  ['Tests', 'unit-tests', 'Unit tests'],
  ['Tests', 'coverage', 'Coverage'],
  ['Tests', 'hollow-tests', 'Tests that assert nothing'],
  ['Tests', 'e2e', 'Main user flows in a real browser'],
  ['UI', 'layout', 'Layout invariants (sideways scroll, clipped text)'],
  ['UI', 'a11y', 'Accessibility (axe)'],
  ['Data', 'db-schema', 'Migrations rebuild the schema'],
  ['Data', 'races', 'Concurrent writes'],
  ['Security', 'sast', 'Code scanning (CodeQL)'],
  ['Security', 'secrets', 'Secrets in the history'],
  ['Security', 'request-rules', 'Every route: auth, bad input, never 5xx'],
  ['Supply chain', 'pins', 'Actions pinned to commit SHAs'],
  ['Supply chain', 'workflow-audit', 'Workflow audit (zizmor)'],
  ['Supply chain', 'cves', 'Known vulnerabilities (none new)'],
  ['Supply chain', 'cooldown', '7-day install cooldown'],
  ['Supply chain', 'install-scripts', 'No dependency install scripts'],
  ['Process', 'check-contract', 'One check command (format, lint, types, tests)'],
  ['Process', 'pr-rules', 'PR title and size'],
  ['Process', 'pr-template', 'PR template (why, risk, rollback)'],
  ['Process', 'design-note', 'Design note before risky work'],
  ['Process', 'review-brief', 'Fresh-reviewer brief'],
]

/** @typedef {{concern: string, tool: string, runs: string, canaries?: string[]}} Check */
/** @typedef {{name: string, caught: boolean, result: string, pr?: string}} Result */

/** @param {string} path */
const load = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined)

/**
 * One cell: the tool and when it runs, then whether a canary proved it red.
 * @param {Check | undefined} check @param {Map<string, Result>} results
 */
export function cell(check, results) {
  if (!check) return '—'
  const head = `${check.tool} · ${check.runs}`
  const proofs = (check.canaries ?? []).map((n) => ({ n, r: results.get(n) }))
  const caught = proofs.filter((p) => p.r?.caught)
  const missed = proofs.filter((p) => p.r && !p.r.caught)
  const link = (/** @type {{n: string, r?: Result}} */ p) => (p.r?.pr ? `[${p.n}](${p.r.pr})` : p.n)
  if (missed.length) return `⚠️ ${head} · **canary stayed green: ${missed.map(link).join(', ')}**`
  if (caught.length) return `✅ ${head} · proven red by ${caught.map(link).join(', ')}`
  return `☑️ ${head} · not proven by a canary yet`
}

/**
 * @param {{name: string, kit: {checks: Check[]}, results: Result[]}[]} repos
 * @returns {string} Markdown
 */
export function render(repos) {
  const maps = repos.map((r) => ({
    checks: new Map(r.kit.checks.map((c) => [c.concern, c])),
    results: new Map(r.results.map((x) => [x.name, x])),
  }))
  const lines = [
    `| Area | Check | ${repos.map((r) => r.name).join(' | ')} |`,
    `|---|---|${repos.map(() => '---').join('|')}|`,
  ]
  for (const [area, id, label] of STANDARD)
    lines.push(`| ${area} | ${label} | ${maps.map((m) => cell(m.checks.get(id), m.results)).join(' | ')} |`)

  const summary = repos.map((r, i) => {
    const m = maps[i]
    if (!m) return ''
    const covered = STANDARD.filter(([, id]) => m.checks.has(id)).length
    const proven = STANDARD.filter(([, id]) => cell(m.checks.get(id), m.results).startsWith('✅')).length
    const stayedGreen = r.results.filter((x) => !x.caught)
    return `- **${r.name}:** ${covered} of ${STANDARD.length} checks in place, ${proven} proven red by a canary` +
      (!r.results.length
        ? '; no canary run recorded yet'
        : stayedGreen.length
          ? `; ${stayedGreen.length} of ${r.results.length} canaries stayed green: ${stayedGreen.map((x) => `${x.name} (${x.result})`).join(', ')}`
          : `; all ${r.results.length} canaries run were caught`)
  })
  return [
    'Legend: ✅ in place and proven red by a planted bad change · ☑️ in place, no canary yet · ⚠️ a canary stayed green (the check is broken) · — missing',
    '',
    ...lines,
    '',
    ...summary,
    '',
  ].join('\n')
}

/**
 * Every check a repo records, later layers winning over what was there before the kit.
 * @param {string} repo @returns {Check[]}
 */
export function loadChecks(repo) {
  const dir = join(repo, 'quality/checks')
  if (!existsSync(dir)) return existingChecks(repo, detect(repo))
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort((a, b) => (a === 'existing.json' ? -1 : b === 'existing.json' ? 1 : a.localeCompare(b)))
  /** @type {Map<string, Check>} */
  const out = new Map()
  for (const f of files) for (const c of load(join(dir, f)).checks ?? []) out.set(c.concern, c)
  return [...out.values()]
}

/** @param {string[]} args `name=repo[:canaries.json]` */
export function report(args) {
  const repos = args.map((arg) => {
    const [name = arg, rest = ''] = arg.split('=')
    const [repo = '', canaryFile] = rest.split(':')
    // A repo without the kit (a team's repo on day one) is read from its package.json and CI alone.
    const kit = { checks: loadChecks(repo) }
    const results = load(canaryFile ?? join(repo, 'quality/canaries.result.json'))?.results ?? []
    return { name, kit, results }
  })
  return render(repos)
}
