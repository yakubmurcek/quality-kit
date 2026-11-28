// @ts-check
/**
 * `qk init`: install the repo layer of the kit into a repository, layer by layer, so each can go in its own PR.
 * Never overwrites a file that exists (prints it as skipped) unless --force; edits only what it names.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { canariesFor } from './canary-templates.mjs'
import { detect, nextPublicPages, unpinnedActions } from './detect.mjs'

const KIT = join(import.meta.dirname, '..')
export const AXE_VERSION = '4.14.0' // @axe-core/playwright, older than the 7-day cooldown

/** @typedef {{concern: string, tool: string, runs: string, canaries?: string[]}} Check */
/** @typedef {ReturnType<typeof detect>} Facts */

/**
 * Each layer: the template files it copies (from layers/<dir>/) and the checks it records in quality/checks/<layer>.json
 * (one file per layer, so layers installed in separate PRs never conflict).
 * @type {Record<string, {stacks: string[], files: [string, string][], checks: (f: Facts) => Check[], about: string}>}
 */
export const LAYERS = {
  contract: {
    about: 'one `check` script (format, lint, types, tests) that agents, the pre-push hook and people run',
    stacks: ['ts', 'js'],
    files: [],
    checks: (f) => [{ concern: 'check-contract', tool: `${f.packageManager ?? 'npm'} run check`, runs: 'before every push (hook) and before done' }],
  },
  guard: {
    about: 'checks-not-loosened guard + ratchets, in CI on every PR',
    stacks: ['ts', 'js', 'python'],
    files: [
      ['common', 'quality/guard.mjs'],
      ['common', '.github/workflows/quality-guard.yml'],
    ],
    checks: () => [
      { concern: 'not-loosened', tool: 'quality/guard.mjs', runs: 'every PR', canaries: ['skipped test', 'lint suppression'] },
      { concern: 'ratchet', tool: 'quality/guard.mjs', runs: 'every PR', canaries: ['raised ratchet'] },
    ],
  },
  supply: {
    about: 'pinned actions (zizmor), no new CVE (osv-scanner), no secret (gitleaks), install cooldown',
    stacks: ['ts', 'js', 'python'],
    files: [
      ['common', 'quality/supply-chain.sh'],
      ['common', 'quality/osv-ratchet.mjs'],
      ['common', '.github/zizmor.yml'],
      ['common', '.github/workflows/quality-supply-chain.yml'],
    ],
    checks: (f) => [
      { concern: 'pins', tool: 'zizmor (hash-pin policy)', runs: 'every push + nightly', canaries: ['unpinned action'] },
      { concern: 'workflow-audit', tool: 'zizmor', runs: 'every push + nightly' },
      { concern: 'cves', tool: 'osv-scanner + ratchet', runs: 'every push + nightly', canaries: ['new known vulnerability'] },
      { concern: 'secrets', tool: 'gitleaks (whole history)', runs: 'every push + nightly', canaries: ['committed secret'] },
      { concern: 'cooldown', tool: f.packageManager === 'pnpm' ? 'pnpm minimumReleaseAge 7 days' : 'npm min-release-age 7 days', runs: 'every install' },
      { concern: 'install-scripts', tool: f.packageManager === 'pnpm' ? 'pnpm 10 (blocked unless listed)' : 'npm ignore-scripts', runs: 'every install' },
    ],
  },
  tests: {
    about: 'every unit test must assert something (Vitest)',
    stacks: ['ts', 'js'],
    files: [['ts', 'test/setup/require-assertions.ts']],
    checks: () => [{ concern: 'hollow-tests', tool: 'vitest expect.hasAssertions', runs: 'every push', canaries: ['hollow test'] }],
  },
  ui: {
    about: 'layout invariants + axe on every public page, phone and desktop (Playwright)',
    stacks: ['ts', 'js'],
    files: [['ts', 'e2e/layout.spec.ts']],
    checks: () => [
      { concern: 'layout', tool: 'Playwright layout invariants', runs: 'every push', canaries: ['overflowing layout'] },
      { concern: 'a11y', tool: '@axe-core/playwright (serious + critical)', runs: 'every push' },
    ],
  },
  docs: {
    about: 'PR template, design-note template, review briefs',
    stacks: ['ts', 'js', 'python'],
    files: [
      ['common', '.github/pull_request_template.md'],
      ['common', 'docs/design-notes/TEMPLATE.md'],
      ['common', 'quality/review-briefs/per-pr.md'],
      ['common', 'quality/review-briefs/hiring.md'],
    ],
    checks: () => [
      { concern: 'pr-template', tool: '.github/pull_request_template.md', runs: 'every PR (by hand)' },
      { concern: 'design-note', tool: 'docs/design-notes/TEMPLATE.md', runs: 'schema, auth, money, >1 day' },
      { concern: 'review-brief', tool: 'quality/review-briefs/', runs: 'every PR (sensor) + hiring review' },
    ],
  },
}

/** The checks a repo already has before the kit, read from its package.json and workflows. @param {string} root @param {Facts} f */
export function existingChecks(root, f) {
  const ci = f.workflows.map((w) => readFileSync(join(root, '.github/workflows', w), 'utf8')).join('\n')
  const inCi = (/** @type {RegExp} */ re) => re.test(ci)
  /** @type {Check[]} */
  const out = []
  if (f.hasTypeScript && inCi(/\btsc\b/)) out.push({ concern: 'types', tool: 'tsc --noEmit (strict)', runs: 'every push', canaries: ['type error'] })
  const lint = f.linters.filter((l) => l === 'biome' || l === 'eslint')
  if (lint.length && inCi(/\blint\b|biome|eslint/)) out.push({ concern: 'lint', tool: lint.join(' + '), runs: 'every push' })
  if (f.linters.includes('prettier') && inCi(/prettier/)) out.push({ concern: 'format', tool: 'prettier --check', runs: 'every push' })
  if (f.linters.includes('knip') && inCi(/knip/)) out.push({ concern: 'dead-code', tool: 'knip', runs: 'every push' })
  if (f.linters.includes('jscpd') && inCi(/jscpd/)) out.push({ concern: 'copy-paste', tool: 'jscpd', runs: 'every push' })
  if (f.unitTests && inCi(/\btest\b/)) out.push({ concern: 'unit-tests', tool: f.unitTests, runs: 'every push' })
  if (inCi(/coverage/)) out.push({ concern: 'coverage', tool: `${f.unitTests ?? ''} coverage`.trim(), runs: 'every push' })
  if (f.e2e && inCi(/test:e2e|playwright test/)) out.push({ concern: 'e2e', tool: 'Playwright main flows', runs: 'every push' })
  if (f.database === 'supabase' && inCi(/db:check|db-schema/)) out.push({ concern: 'db-schema', tool: 'migrations rebuild = schema file', runs: 'every push' })
  if (inCi(/PR title|pull_request\.title/)) out.push({ concern: 'pr-rules', tool: 'PR title + size checks', runs: 'every PR' })
  if (scripts(root).check) out.push({ concern: 'check-contract', tool: `${f.packageManager ?? 'npm'} run check`, runs: 'by hand / hooks' })
  return out
}

/** package.json's scripts, or none. @param {string} root @returns {Record<string, string>} */
function scripts(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts ?? {}
  } catch {
    return {}
  }
}

/**
 * The one `check` command, built from what the repo already runs: format check, lint, types, unit tests.
 * The format step is CI's own prettier command when CI has one, so `check` and CI judge the same files.
 * @param {Record<string, string>} have the repo's scripts @param {Facts} f @param {string} [ci] the workflows' text
 * @returns {string | undefined}
 */
export function checkScript(have, f, ci = '') {
  const run = (/** @type {string} */ name) => `${f.packageManager ?? 'npm'} run ${name}`
  const steps = []
  if (have['format:check']) steps.push(run('format:check'))
  else if (f.linters.includes('prettier')) steps.push(/prettier --check [^\n&|;]+/.exec(ci)?.[0].trim() ?? 'prettier --check .')
  else if (f.linters.includes('biome')) steps.push('biome format .')
  if (have.lint) steps.push(run('lint'))
  if (have.typecheck) steps.push(run('typecheck'))
  else if (f.hasTypeScript) steps.push('tsc --noEmit')
  if (have.test) steps.push(run('test'))
  return steps.length ? steps.join(' && ') : undefined
}

/** @param {string} root @param {string} file @param {string} text */
function write(root, file, text) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), text)
}

/** Adds the hollow-test setup file to the Vitest config's setupFiles. @param {string} text @returns {string | undefined} */
export function addVitestSetup(text, setup = './test/setup/require-assertions.ts') {
  if (text.includes(setup)) return text
  const list = /setupFiles:\s*\[([^\]]*)\]/.exec(text)
  if (list) {
    const items = list[1]?.trim().replace(/,\s*$/, '')
    return text.replace(list[0], `setupFiles: [${items ? `${items}, ` : ''}'${setup}']`)
  }
  const single = /setupFiles:\s*(['"][^'"]+['"])/.exec(text)
  if (single) return text.replace(single[0], `setupFiles: [${single[1]}, '${setup}']`)
  const testBlock = /(\n(\s*)test:\s*\{\n)/.exec(text)
  if (testBlock) return text.replace(testBlock[0], `${testBlock[1]}${testBlock[2]}  setupFiles: ['${setup}'],\n`)
  return undefined
}

/** Merges the install cooldown into pnpm-workspace.yaml or .npmrc. @param {string} root @param {Facts} f @returns {string} */
function cooldown(root, f) {
  if (f.packageManager === 'pnpm') {
    const path = join(root, 'pnpm-workspace.yaml')
    const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
    const age = /^minimumReleaseAge:\s*(\d+)/m.exec(text)?.[1]
    if (Number(age) >= 10080) return 'pnpm-workspace.yaml already has minimumReleaseAge (7 days or more)'
    if (age !== undefined) return `pnpm-workspace.yaml has minimumReleaseAge ${age} (under 7 days): raise it to 10080 by hand`
    const block =
      '# Supply chain: a package version must be a week old before it installs (most hijacked releases are pulled\n' +
      '# within days). pnpm 10 already runs no dependency install scripts unless listed in onlyBuiltDependencies.\n' +
      'minimumReleaseAge: 10080\n'
    write(root, 'pnpm-workspace.yaml', text ? `${text.trimEnd()}\n\n${block}` : block)
    return 'pnpm-workspace.yaml: minimumReleaseAge 10080 (7 days)'
  }
  const path = join(root, '.npmrc')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  // A setting counts only with the value the kit needs: `ignore-scripts=false` or a shorter cooldown is replaced.
  const value = (/** @type {string} */ key) => new RegExp(`^\\s*${key}\\s*=\\s*(\\S+)`, 'm').exec(text)?.[1]
  const want = ['ignore-scripts=true', 'min-release-age=7', 'save-exact=true'].filter((l) => {
    const [key = '', need = ''] = l.split('=')
    const have = value(key)
    return key === 'min-release-age' ? !(Number(have) >= Number(need)) : have !== need
  })
  const kept = text.split('\n').filter((line) => !want.some((l) => new RegExp(`^\\s*${l.split('=')[0]}\\s*=`).test(line))).join('\n')
  if (!want.length) return '.npmrc already has the supply-chain settings'
  write(root, '.npmrc', `${kept.trimEnd()}${kept.trim() ? '\n' : ''}# Supply chain: no install scripts, exact versions, 7-day cooldown (npm 11.10+).\n${want.join('\n')}\n`)
  return `.npmrc: ${want.join(', ')}`
}

/** Numbers in test files that may only go down (`const MAX_FOO = 63`), found so the guard watches them. @param {string} root */
export function findRatchets(root) {
  const out = []
  for (const dir of ['test', 'tests']) {
    const base = join(root, dir)
    if (!existsSync(base)) continue
    for (const name of readdirSync(base, { recursive: true })) {
      const file = join(base, String(name))
      if (!statSync(file).isFile() || !/\.[cm]?[jt]sx?$/.test(file)) continue
      for (const m of readFileSync(file, 'utf8').matchAll(/^const (MAX_[A-Z0-9_]+)\s*=\s*\d+/gm))
        out.push({ file: relative(root, file), pattern: `^const ${m[1]}\\s*=\\s*(\\d+)` })
    }
  }
  return out
}

/**
 * @param {string} root
 * @param {{layers?: string[], force?: boolean, dryRun?: boolean, log?: (s: string) => void}} [opts]
 */
export function init(root, opts = {}) {
  const log = opts.log ?? console.log
  const facts = detect(root)
  log(`stack: ${facts.stack}${facts.framework ? ` (${facts.framework})` : ''}, package manager: ${facts.packageManager ?? 'none'}`)
  log(`tests: ${facts.unitTests ?? 'none'} + ${facts.e2e ?? 'no e2e'}; lint: ${facts.linters.join(', ') || 'none'}; database: ${facts.database ?? 'none'}`)
  if (facts.stack === 'python') log('python: the guard, supply chain and docs layers apply; a Python check adapter is not packaged yet')

  const chosen = opts.layers ?? Object.keys(LAYERS)
  /** @type {Record<string, Check[]>} what each file under quality/checks/ will hold */
  const manifests = {}
  /** @type {Record<string, import('./canaries.mjs').Canary[]>} what each file under quality/canaries/ will hold */
  const canaryFiles = {}
  if (!existsSync(join(root, 'quality/checks/existing.json'))) {
    manifests.existing = existingChecks(root, facts)
    canaryFiles.existing = canariesFor('existing', facts, root)
  }
  const todo = []

  for (const name of chosen) {
    const layer = LAYERS[name]
    if (!layer) throw new Error(`no layer ${name}; layers: ${Object.keys(LAYERS).join(', ')}`)
    if (!layer.stacks.includes(facts.stack)) {
      log(`- ${name}: not for a ${facts.stack} repo, skipped`)
      continue
    }
    log(`+ ${name}: ${layer.about}`)
    for (const [dir, file] of layer.files) {
      const target = name === 'ui' && facts.e2eDir ? file.replace(/^e2e\//, `${facts.e2eDir}/`) : file
      if (existsSync(join(root, target)) && !opts.force) {
        log(`    skipped ${target} (exists; --force replaces it)`)
        continue
      }
      log(`    ${target}`)
      if (!opts.dryRun) {
        mkdirSync(dirname(join(root, target)), { recursive: true })
        copyFileSync(join(KIT, 'layers', dir, file), join(root, target))
      }
    }
    manifests[name] = layer.checks(facts)
    canaryFiles[name] = canariesFor(name, facts, root)

    if (name === 'contract') {
      const have = scripts(root)
      const ci = facts.workflows.map((w) => readFileSync(join(root, '.github/workflows', w), 'utf8')).join('\n')
      const check = checkScript(have, facts, ci)
      if (have.check) log(`    package.json already has check: ${have.check}`)
      else if (!check) todo.push('contract: add a "check" script (format, lint, types, tests); nothing to build it from')
      else {
        log(`    package.json scripts.check = ${check}`)
        if (!opts.dryRun) {
          const path = join(root, 'package.json')
          const pkg = JSON.parse(readFileSync(path, 'utf8'))
          pkg.scripts = { ...pkg.scripts, check }
          writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`)
        }
      }
    }
    if (name === 'guard') {
      const path = join(root, 'quality/guard.json')
      const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
      const ratchets = [...new Map([...(settings.ratchets ?? []), ...findRatchets(root)].map((r) => [r.file + r.pattern, r])).values()]
      if (ratchets.length) log(`    ratchets watched: ${ratchets.map((r) => r.file).join(', ')}`)
      if (!opts.dryRun) write(root, 'quality/guard.json', `${JSON.stringify({ ...settings, ratchets }, null, 2)}\n`)
    }
    if (name === 'supply') {
      log(`    ${opts.dryRun ? '(dry run) ' : ''}${opts.dryRun ? 'cooldown' : cooldown(root, facts)}`)
      const ignore = join(root, '.gitignore')
      const ignored = existsSync(ignore) ? readFileSync(ignore, 'utf8') : ''
      if (!opts.dryRun && !/^\/?\.tools\/?$/m.test(ignored)) {
        writeFileSync(ignore, `${ignored.trimEnd()}${ignored ? '\n\n' : ''}# quality kit: the scanners quality/supply-chain.sh downloads\n.tools/\n`)
        log('    .gitignore: .tools/')
      }
      const unpinned = unpinnedActions(root)
      if (unpinned.length) todo.push(`pin ${unpinned.length} actions to commit SHAs (e.g. \`pinact run\`): ${unpinned.slice(0, 3).join('; ')}…`)
      todo.push('record today\'s known vulnerabilities: RECORD=1 quality/supply-chain.sh (then only remove lines)')
      todo.push('turn on CodeQL default setup and secret scanning push protection (repo Settings → Code security)')
    }
    if (name === 'tests') {
      if (facts.unitTests !== 'vitest') todo.push('hollow-test rule: only Vitest is automated; for Jest add expect.hasAssertions() in a setupFilesAfterEach file')
      else if (facts.vitestConfig && !opts.dryRun) {
        const path = join(root, facts.vitestConfig)
        const next = addVitestSetup(readFileSync(path, 'utf8'))
        if (next === undefined) todo.push(`add './test/setup/require-assertions.ts' to setupFiles in ${facts.vitestConfig}`)
        else writeFileSync(path, next)
        log(`    ${facts.vitestConfig}: setupFiles`)
      }
      todo.push('run the unit tests: each test the rule fails asserts nothing yet; wrap its getBy… in expect(…)')
    }
    if (name === 'ui') {
      if (!facts.e2e) todo.push('ui: needs Playwright (npm init playwright@latest), then re-run')
      const pagesFile = 'quality/pages.json'
      if (!existsSync(join(root, pagesFile)) && !opts.dryRun) {
        const pages = facts.framework === 'next' ? nextPublicPages(root) : [{ path: '/', name: 'home' }]
        write(root, pagesFile, `${JSON.stringify({ pages, axeKnown: {} }, null, 2)}\n`)
        log(`    ${pagesFile}: ${pages.length} pages (edit: drop the ones that need a login or data)`)
      }
      todo.push(`${facts.packageManager ?? 'npm'} add -D --save-exact @axe-core/playwright@${AXE_VERSION}`)
    }
  }

  if (!opts.dryRun)
  {
    for (const [name, list] of Object.entries(manifests)) write(root, `quality/checks/${name}.json`, `${JSON.stringify({ checks: list }, null, 2)}\n`)
    for (const [name, list] of Object.entries(canaryFiles))
      if (list.length) write(root, `quality/canaries/${name}.json`, `${JSON.stringify({ canaries: list }, null, 2)}\n`)
  }
  log('\nnext, by hand:')
  for (const t of todo) log(`  - ${t}`)
  log('  - commit with a line "Quality-exception: installs the quality kit" (the guard sees new check configs)')
  return { facts, manifests, todo }
}
