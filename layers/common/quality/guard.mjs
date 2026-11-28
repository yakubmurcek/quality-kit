#!/usr/bin/env node
// @ts-check
/**
 * The checks were not loosened: what an agent stuck on a red check is tempted to do instead of fixing the code.
 *
 * Compares this change with where it left the base branch and fails when it
 *   - deletes a test file,
 *   - skips, focuses or marks a test as todo/failing,
 *   - adds a lint or type suppression (@ts-ignore, eslint-disable, biome-ignore, coverage ignores ...),
 *   - edits a check's configuration (tsconfig, linters, test runners, CI, supply-chain settings, package scripts),
 *   - raises a ratchet number (quality/baseline.json, or a pattern listed in quality/guard.json),
 * unless a commit message in the change (or the PR description) carries a line `Quality-exception: <why>`.
 * The reason then stays on record; the quality report counts them.
 *
 *     node quality/guard.mjs [--base origin/main] [--json out.json]
 *
 * Settings: quality/guard.json (tests, sources, configs, ratchets, ignore), defaults below. No dependencies: Node 20+ and git.
 * Part of the quality kit; the kit's tests cover this file, so edit it there and re-run `qk init` to update.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const MARK = 'Quality-exception:'

export const DEFAULTS = {
  tests: ['test/**', 'tests/**', 'e2e/**', '**/*.test.*', '**/*.spec.*', '**/__tests__/**'],
  sources: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx', '**/*.mjs', '**/*.cjs', '**/*.mts', '**/*.cts'],
  configs: [
    'tsconfig*.json',
    '**/tsconfig*.json',
    'biome.json',
    'biome.jsonc',
    'eslint.config.*',
    '.eslintrc*',
    '.prettierrc*',
    'prettier.config.*',
    'vitest.config.*',
    'vitest.workspace.*',
    'jest.config.*',
    'playwright.config.*',
    'knip.json',
    'knip.jsonc',
    '.jscpd.json',
    '.npmrc',
    'pnpm-workspace.yaml',
    '.github/**',
    '.husky/**',
    '.lintstagedrc*',
    // The kit's own scripts and settings. Not quality/checks/ or quality/canaries/ (the report's records), not
    // quality/baseline.json or osv-known.txt (their numbers and lines are ratchets, checked below).
    'quality/*.mjs',
    'quality/*.sh',
    'quality/guard.json',
    'quality/pages.json',
    'test/setup/**',
    '**/layout.spec.ts',
  ],
  /** @type {{file: string, pattern: string}[]} numbers that may only go down; the pattern's first group is the number */
  ratchets: [],
  /** files never scanned for suppressions (they name the patterns themselves) */
  ignore: ['quality/**'],
}

const SKIP = /\b(?:it|test|describe|suite|bench)\s*\.\s*(?:skip|only|todo|fails?|fixme|skipIf|runIf|concurrent\.skip)\b|\bx(?:it|test|describe)\s*\(|\bf(?:it|describe)\s*\(/
const SUPPRESS =
  /@ts-(?:ignore|expect-error|nocheck)|eslint-disable|biome-ignore|(?:istanbul|c8|v8)\s+ignore|knip-ignore|jscpd:ignore|NOSONAR|nosemgrep|gitleaks:allow/

/** @param {string} glob */
export function globToRegExp(glob) {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      // `**/` matches zero or more folders, a trailing `**` anything below
      if (glob[i + 2] === '/') {
        out += '(?:.*/)?'
        i += 2
      } else {
        out += '.*'
        i += 1
      }
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else out += /[.+^${}()|[\]\\]/.test(c ?? '') ? `\\${c}` : c
  }
  return new RegExp(`^${out}$`)
}

/** @param {string} file @param {string[]} globs */
export const matches = (file, globs) => globs.some((g) => globToRegExp(g).test(file))

/**
 * Splits a unified diff into files with their added and removed lines.
 * @param {string} diff
 * @returns {Map<string, {added: string[], removed: string[]}>}
 */
export function parseDiff(diff) {
  const files = new Map()
  /** @type {{added: string[], removed: string[]} | undefined} */
  let current
  for (const line of diff.split('\n')) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (header) {
      current = { added: [], removed: [] }
      files.set(header[2], current)
    } else if (!current || line.startsWith('+++') || line.startsWith('---')) continue
    else if (line.startsWith('+')) current.added.push(line.slice(1))
    else if (line.startsWith('-')) current.removed.push(line.slice(1))
  }
  return files
}

/** A workflow edit that only moves `uses:` pins (what Dependabot does) loosens nothing; the pin audit checks them. */
const onlyPinBumps = (/** @type {{added: string[], removed: string[]}} */ change) => {
  const USES = /^\s*(?:-\s*)?uses:\s*([^@\s]+)@/
  if (![...change.added, ...change.removed].every((l) => USES.test(l) || l.trim() === '')) return false
  // Each action keeps its step: as many `uses:` of every owner/repo added as removed (a deleted step is no bump).
  const count = (/** @type {string[]} */ lines) => lines.map((l) => USES.exec(l)?.[1]).filter(Boolean).sort().join('\n')
  return count(change.added) === count(change.removed)
}

/** @param {unknown} value @param {string} path @param {Map<string, number>} out */
function numbers(value, path, out) {
  if (typeof value === 'number') out.set(path, value)
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) numbers(v, path ? `${path}.${k}` : k, out)
  return out
}

/** @param {string | undefined} text @param {string} pattern */
function firstNumber(text, pattern) {
  const m = text === undefined ? null : new RegExp(pattern, 'm').exec(text)
  return m?.[1] === undefined ? undefined : Number(m[1])
}

/**
 * The problems in one change. Pure: everything it reads comes in as arguments, so tests need no git.
 * @param {{
 *   status: {status: string, file: string, to?: string}[],
 *   diff: string,
 *   before: (file: string) => string | undefined,
 *   after: (file: string) => string | undefined,
 *   settings?: Partial<typeof DEFAULTS>,
 * }} change
 * @returns {string[]}
 */
export function findProblems({ status, diff, before, after, settings = {} }) {
  const s = { ...DEFAULTS, ...settings }
  const problems = []
  const changes = parseDiff(diff)

  for (const { status: st, file, to } of status) {
    if (st.startsWith('D') && matches(file, s.tests)) problems.push(`deletes the test file ${file}`)
    // A rename keeps the test only if it still lands where the test runner looks.
    if (st.startsWith('R') && matches(file, s.tests) && to !== undefined && !matches(to, s.tests))
      problems.push(`moves the test file ${file} out of the tests: ${to}`)
    // The diff files a rename under its new name only; renaming a config away (biome.json → biome.json.off) is an edit.
    if (st.startsWith('R') && matches(file, s.configs) && !matches(file, s.ignore))
      problems.push(`renames a check's configuration: ${file} → ${to}`)
  }

  for (const [file, change] of changes) {
    if (matches(file, s.ignore)) continue
    const isTest = matches(file, s.tests)
    const isSource = matches(file, s.sources)
    for (const line of change.added) {
      if (isTest && SKIP.test(line)) problems.push(`skips or focuses a test in ${file}: ${line.trim()}`)
      if ((isSource || isTest) && SUPPRESS.test(line)) problems.push(`adds a suppression in ${file}: ${line.trim()}`)
    }
  }

  for (const [file, change] of changes) {
    if (!matches(file, s.configs)) continue
    if (file.startsWith('.github/workflows/') && onlyPinBumps(change)) continue
    problems.push(`changes a check's configuration: ${file}`)
  }

  if (changes.has('package.json')) {
    const scripts = (/** @type {string | undefined} */ text) => {
      try {
        // The commands the checks run, and the install settings (which packages may run install scripts, forced versions).
        const pkg = text ? JSON.parse(text) : {}
        return JSON.stringify([pkg.scripts ?? {}, pkg.pnpm ?? {}, pkg.overrides ?? {}, pkg.resolutions ?? {}])
      } catch {
        return 'unreadable'
      }
    }
    if (scripts(before('package.json')) !== scripts(after('package.json')))
      problems.push('changes the package.json scripts or install settings (pnpm, overrides, resolutions)')
  }

  const known = 'quality/osv-known.txt'
  if (changes.has(known)) {
    // Package + advisory, as osv-ratchet.mjs compares them: a version bump rewriting a line adds nothing.
    const key = (/** @type {string} */ l) => l.trim().replace(/@[^@\s]+ /, ' ')
    const entries = (/** @type {string[]} */ lines) => lines.filter((l) => l.trim() && !l.startsWith('#')).map(key)
    const removed = new Set(entries(changes.get(known)?.removed ?? []))
    const added = entries(changes.get(known)?.added ?? []).filter((k) => !removed.has(k))
    if (added.length) problems.push(`adds ${added.length} known vulnerabilities to ${known}: ${added.slice(0, 3).join(', ')}`)
  }
  const baseline = 'quality/baseline.json'
  if (changes.has(baseline)) {
    const parse = (/** @type {string | undefined} */ t) => numbers(t ? JSON.parse(t) : {}, '', new Map())
    const old = parse(before(baseline))
    for (const [key, value] of parse(after(baseline))) {
      const was = old.get(key)
      if (was !== undefined && value > was) problems.push(`raises ${key} in ${baseline}: ${was} → ${value}`)
    }
  }
  for (const { file, pattern } of s.ratchets) {
    const was = firstNumber(before(file), pattern)
    const now = firstNumber(after(file), pattern)
    if (was !== undefined && now !== undefined && now > was) problems.push(`raises the ratchet in ${file}: ${was} → ${now}`)
    if (was !== undefined && now === undefined) problems.push(`removes the ratchet in ${file} (${pattern})`)
  }
  return problems
}

/** @param {string} text */
export const exceptionReasons = (text) =>
  text
    .split('\n')
    .filter((l) => l.startsWith(MARK) && l.slice(MARK.length).trim())
    .map((l) => l.slice(MARK.length).trim())

/** @param {string[]} args @param {string} cwd */
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })

/** The base's settings, never the change's own: a change could otherwise switch the guard off for itself. @param {string} root @param {string} base */
function loadSettings(root, base) {
  try {
    return JSON.parse(git(['show', `${base}:quality/guard.json`], root))
  } catch {
    return {}
  }
}

/** @param {string[]} argv */
function main(argv) {
  const root = git(['rev-parse', '--show-toplevel'], process.cwd()).trim()
  const flag = (/** @type {string} */ name) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const ref = flag('--base') || process.env.CHECK_BASE || 'origin/main'
  let base
  try {
    base = git(['merge-base', ref, 'HEAD'], root).trim()
  } catch {
    console.log(`guard: no base ${ref} to compare with (first commit or shallow clone): nothing to check`)
    return 0
  }
  // The working tree, so uncommitted edits count too; in CI it equals HEAD.
  const status = git(['diff', '--name-status', '-M', base], root)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [st = '', file = '', to] = l.split('\t')
      return { status: st, file, to }
    })
  // Files not yet added to git count as new files, so a local run sees what CI will see.
  // Not the canaries' result file: it is a record the kit writes, not a setting.
  const untracked = git(['ls-files', '--others', '--exclude-standard'], root)
    .split('\n')
    .filter((f) => f && f !== 'quality/canaries.result.json')
  for (const file of untracked) status.push({ status: 'A', file, to: undefined })
  const diff = [
    git(['diff', '-M', '--unified=0', base], root),
    ...untracked.map((file) => {
      const text = existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : ''
      return `diff --git a/${file} b/${file}\n${text.split('\n').map((l) => `+${l}`).join('\n')}`
    }),
  ].join('\n')
  const before = (/** @type {string} */ file) => {
    try {
      return git(['show', `${base}:${file}`], root)
    } catch {
      return undefined
    }
  }
  const after = (/** @type {string} */ file) => {
    const path = join(root, file)
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }
  const problems = findProblems({ status, diff, before, after, settings: loadSettings(root, base) })
  const reasons = exceptionReasons(`${git(['log', '--format=%B', `${base}..HEAD`], root)}\n${process.env.PR_BODY ?? ''}`)
  const out = flag('--json')
  if (out) writeFileSync(out, `${JSON.stringify({ base, problems, exceptions: reasons }, null, 1)}\n`)

  if (problems.length === 0) {
    console.log('guard: no check was loosened')
    return 0
  }
  console.log(`This change loosens the checks:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  if (reasons.length > 0) {
    console.log(`Accepted on the recorded reason: ${reasons.join('; ')}`)
    return 0
  }
  console.log(`Fix the code instead, or add a line "${MARK} <why>" to a commit message or the PR description.`)
  return 1
}

/** True when node runs this file itself (also through a symlink or a path with spaces), not when a test imports it. */
const isMain = () => Boolean(process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
if (isMain()) process.exit(main(process.argv.slice(2)))
