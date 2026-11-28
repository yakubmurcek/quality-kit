// @ts-check
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { canaries, parseCheckRuns, plant, settled } from '../lib/canaries.mjs'
import { execFileSync } from 'node:child_process'
import { detect, nextPublicPages, unpinnedActions } from '../lib/detect.mjs'
import { addVitestSetup, findRatchets, init } from '../lib/init.mjs'
import { cell, loadChecks, render, STANDARD } from '../lib/report.mjs'
import { exceptionReasons, findProblems, globToRegExp, matches, parseDiff } from '../layers/common/quality/guard.mjs'
import { compare, findings, formatKnown, readKnown } from '../layers/common/quality/osv-ratchet.mjs'

/** A fake repository: path → content. */
function repo(/** @type {Record<string, string>} */ files) {
  const root = mkdtempSync(join(tmpdir(), 'qk-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

/** A one-file unified diff. */
const diffOf = (/** @type {string} */ file, /** @type {string[]} */ added, /** @type {string[]} */ removed = []) =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, '@@ -1 +1 @@', ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join('\n')

const problemsFor = (/** @type {string} */ diff, /** @type {Partial<Parameters<typeof findProblems>[0]>} */ extra = {}) =>
  findProblems({ status: [], diff, before: () => undefined, after: () => undefined, ...extra })

describe('guard', () => {
  it('matches globs the way the settings mean them', () => {
    assert.ok(globToRegExp('**/*.test.*').test('test/a.test.ts'))
    assert.ok(globToRegExp('**/*.test.*').test('a.test.ts'))
    assert.ok(globToRegExp('.github/**').test('.github/workflows/ci.yml'))
    assert.ok(!globToRegExp('tsconfig*.json').test('app/tsconfig.json'))
    assert.ok(matches('app/tsconfig.json', ['**/tsconfig*.json']))
    assert.ok(!matches('src/app.ts', ['test/**', '**/*.test.*']))
  })

  it('reads added and removed lines per file', () => {
    const files = parseDiff(`${diffOf('a.ts', ['new'], ['old'])}\n${diffOf('b.ts', ['x'])}`)
    assert.deepEqual(files.get('a.ts'), { added: ['new'], removed: ['old'] })
    assert.deepEqual(files.get('b.ts'), { added: ['x'], removed: [] })
  })

  it('flags skipped, focused and todo tests, and leaves normal ones alone', () => {
    for (const line of ["it.skip('x', () => {})", "test.only('x')", "describe.skip('x')", "it.todo('x')", "xit('x')", "it.skipIf(ci)('x')", "test.fixme('x')", "test.fail('x')"])
      assert.equal(problemsFor(diffOf('test/a.test.ts', [line])).length, 1, line)
    assert.deepEqual(problemsFor(diffOf('test/a.test.ts', ["it('skips nothing', () => expect(skip).toBe(1))"])), [])
  })

  it('flags suppressions in source and tests, not in prose', () => {
    for (const line of ['// @ts-ignore', '// @ts-expect-error', '/* eslint-disable */', '// biome-ignore lint: x', '/* istanbul ignore next */', '/* v8 ignore next */'])
      assert.equal(problemsFor(diffOf('lib/a.ts', [line])).length, 1, line)
    assert.deepEqual(problemsFor(diffOf('README.md', ['use // @ts-ignore never'])), [])
    assert.deepEqual(problemsFor(diffOf('quality/guard.mjs', ['/@ts-ignore/'])).filter((p) => p.includes('suppression')), [])
  })

  it('flags a deleted test file and an edited check config', () => {
    const p = findProblems({ status: [{ status: 'D', file: 'test/a.test.ts' }], diff: diffOf('tsconfig.json', ['"strict": false'], ['"strict": true']), before: () => undefined, after: () => undefined })
    assert.equal(p.length, 2)
    assert.match(p.join('\n'), /deletes the test file test\/a\.test\.ts/)
    assert.match(p.join('\n'), /configuration: tsconfig\.json/)
  })

  it('lets Dependabot move action pins without an exception', () => {
    const bump = diffOf('.github/workflows/ci.yml', ['      - uses: actions/checkout@bbb # v8'], ['      - uses: actions/checkout@aaa # v7'])
    assert.deepEqual(problemsFor(bump), [])
    const other = diffOf('.github/workflows/ci.yml', ['      - run: pnpm test || true'], ['      - run: pnpm test'])
    assert.equal(problemsFor(other).length, 1)
  })

  it('flags changed package scripts but not a dependency bump', () => {
    const before = () => JSON.stringify({ scripts: { test: 'vitest run' }, dependencies: { a: '1' } })
    const bumped = () => JSON.stringify({ scripts: { test: 'vitest run' }, dependencies: { a: '2' } })
    const loosened = () => JSON.stringify({ scripts: { test: 'vitest run --passWithNoTests' } })
    const diff = diffOf('package.json', ['x'])
    assert.deepEqual(problemsFor(diff, { before, after: bumped }), [])
    assert.equal(problemsFor(diff, { before, after: loosened }).length, 1)
  })

  it('flags a raised ratchet number and a removed one, accepts a lowered one', () => {
    const settings = { ratchets: [{ file: 'test/lint.test.ts', pattern: '^const MAX_ENTRIES\\s*=\\s*(\\d+)' }] }
    const diff = diffOf('test/lint.test.ts', ['x'])
    const at = (/** @type {string} */ n) => () => `const MAX_ENTRIES = ${n}\n`
    assert.match(problemsFor(diff, { settings, before: at('63'), after: at('64') }).join(), /63 → 64/)
    assert.deepEqual(problemsFor(diff, { settings, before: at('63'), after: at('60') }), [])
    assert.match(problemsFor(diff, { settings, before: at('63'), after: () => 'gone' }).join(), /removes the ratchet/)
  })

  it('flags a raised number in quality/baseline.json', () => {
    const diff = diffOf('quality/baseline.json', ['x'])
    const p = problemsFor(diff, { before: () => '{"lint":{"errors":3}}', after: () => '{"lint":{"errors":4}}' })
    assert.match(p.join(), /raises lint\.errors/)
  })

  it('does not take a removed workflow step for a pin bump', () => {
    const sha = (/** @type {string} */ c) => c.repeat(40)
    assert.equal(problemsFor(diffOf('.github/workflows/ci.yml', [], [`      - uses: zizmorcore/zizmor-action@${sha('a')}`])).length, 1)
    assert.deepEqual(problemsFor(diffOf('.github/workflows/ci.yml', [`      - uses: actions/checkout@${sha('b')}`], [`      - uses: actions/checkout@${sha('a')}`])), [])
  })

  it('accepts a renamed test file, flags one moved out of the tests', () => {
    assert.deepEqual(findProblems({ status: [{ status: 'R100', file: 'test/a.test.ts', to: 'test/b.test.ts' }], diff: '', before: () => undefined, after: () => undefined }), [])
    assert.equal(findProblems({ status: [{ status: 'R100', file: 'test/a.test.ts', to: 'lib/a.ts' }], diff: '', before: () => undefined, after: () => undefined }).length, 1)
  })

  it('flags a check config renamed away', () => {
    assert.equal(findProblems({ status: [{ status: 'R100', file: 'biome.json', to: 'biome.json.off' }], diff: '', before: () => undefined, after: () => undefined }).length, 1)
  })

  it('takes an osv-known line rewritten to a new version for no new vulnerability', () => {
    assert.deepEqual(problemsFor(diffOf('quality/osv-known.txt', ['a@2 GHSA-2'], ['a@1 GHSA-1', 'a@1 GHSA-2'])), [])
  })

  it('lets the ratchet lists shrink and flags a new known vulnerability', () => {
    assert.deepEqual(problemsFor(diffOf('quality/osv-known.txt', [], ['next@15.1.0 GHSA-1'])), [])
    assert.equal(problemsFor(diffOf('quality/osv-known.txt', ['next@15.1.0 GHSA-2'])).length, 1)
    assert.deepEqual(problemsFor(diffOf('quality/checks/ui.json', ['{}'])), [])
    assert.equal(problemsFor(diffOf('quality/pages.json', ['{}'])).length, 1)
  })

  it('reads only non-empty Quality-exception lines', () => {
    assert.deepEqual(exceptionReasons('fix: x\n\nQuality-exception: root reads every file\nQuality-exception:   \n'), ['root reads every file'])
  })
})

describe('osv ratchet', () => {
  const scan = { results: [{ packages: [{ package: { name: 'vite', version: '5.4.21' }, vulnerabilities: [{ id: 'GHSA-1' }, { id: 'GHSA-2' }] }] }] }
  it('lists each package, version and advisory once', () => {
    assert.deepEqual(findings(scan), ['vite@5.4.21 GHSA-1', 'vite@5.4.21 GHSA-2'])
    assert.deepEqual(findings({}), [])
  })
  it('fails on a new finding, reports fixed ones', () => {
    assert.deepEqual(compare(['a GHSA-1', 'b GHSA-9'], ['a GHSA-1', 'c GHSA-3']), { added: ['b GHSA-9'], fixed: ['c GHSA-3'] })
  })
  it('keeps an advisory known across a version bump of its package', () => {
    assert.deepEqual(compare(['next@15.1.5 GHSA-B'], ['next@15.1.0 GHSA-A', 'next@15.1.0 GHSA-B']), { added: [], fixed: ['next@15.1.0 GHSA-A'] })
  })
  it('round-trips the list with its count line', () => {
    const text = formatKnown(['a GHSA-1'])
    assert.match(text, /^# count: 1$/m)
    assert.deepEqual(readKnown(text), ['a GHSA-1'])
  })
})

describe('detect', () => {
  it('reads a Next.js + pnpm + Vitest + Playwright + Supabase repo', () => {
    const root = repo({
      'package.json': JSON.stringify({ dependencies: { next: '15' }, devDependencies: { typescript: '5', vitest: '2', '@biomejs/biome': '2', eslint: '9' } }),
      'pnpm-lock.yaml': '',
      'tsconfig.json': '{}',
      'vitest.config.ts': '',
      'playwright.config.ts': "export default { testDir: './e2e' }",
      'supabase/migrations/1.sql': '',
      '.github/workflows/ci.yml': 'jobs: {}',
    })
    const f = detect(root)
    assert.equal(f.stack, 'ts')
    assert.equal(f.packageManager, 'pnpm')
    assert.equal(f.framework, 'next')
    assert.equal(f.unitTests, 'vitest')
    assert.equal(f.e2eDir, 'e2e')
    assert.equal(f.database, 'supabase')
    assert.deepEqual(f.linters, ['biome', 'eslint'])
    assert.deepEqual(f.workflows, ['ci.yml'])
  })

  it('finds the public App Router pages, without route groups, dynamic segments, api and admin', () => {
    const root = repo({
      'app/page.tsx': '', 'app/pricing/page.tsx': '', 'app/(auth)/login/page.tsx': '', 'app/campaigns/[id]/page.tsx': '',
      'app/api/x/route.ts': '', 'app/admin/users/page.tsx': '', 'app/create/editor/page.tsx': '',
    })
    assert.deepEqual(nextPublicPages(root).map((p) => p.path), ['/', '/create/editor', '/login', '/pricing'])
  })

  it('lists actions not pinned to a full SHA, not local ones', () => {
    const root = repo({ '.github/workflows/ci.yml': `steps:\n  - uses: actions/checkout@v4\n  - uses: actions/setup-node@${'a'.repeat(40)} # v4\n  - uses: ./local\n` })
    assert.deepEqual(unpinnedActions(root), ['ci.yml:2 actions/checkout@v4'])
  })
})

describe('init', () => {
  it('adds the setup file to every shape of Vitest config', () => {
    assert.match(addVitestSetup("test: {\n    setupFiles: [],\n") ?? '', /setupFiles: \['\.\/test\/setup\/require-assertions\.ts'\]/)
    assert.match(addVitestSetup("test: {\n    setupFiles: ['./a.ts'],\n") ?? '', /\['\.\/a\.ts', '\.\/test/)
    assert.match(addVitestSetup("test: {\n    setupFiles: './a.ts',\n") ?? '', /\['\.\/a\.ts', '\.\/test/)
    assert.match(addVitestSetup("export default defineConfig({\n  test: {\n    globals: true,\n") ?? '', /test: \{\n {4}setupFiles/)
    assert.equal(addVitestSetup('export default {}'), undefined)
  })

  it('finds MAX_ ratchet constants in tests', () => {
    const root = repo({ 'test/lint.test.ts': 'const MAX_BASELINE_ENTRIES = 63\n' })
    assert.deepEqual(findRatchets(root), [{ file: 'test/lint.test.ts', pattern: '^const MAX_BASELINE_ENTRIES\\s*=\\s*(\\d+)' }])
  })

  it('installs every layer into a TypeScript repo, keeps existing files, writes the manifest', () => {
    const root = repo({
      'package.json': JSON.stringify({ scripts: { lint: 'biome lint .', test: 'vitest run' }, dependencies: { next: '15' }, devDependencies: { typescript: '5', vitest: '2', prettier: '3' } }),
      'pnpm-lock.yaml': '',
      'tsconfig.json': '{}',
      'vitest.config.ts': 'export default defineConfig({\n  test: {\n    setupFiles: [],\n  },\n})\n',
      'playwright.config.ts': "export default { testDir: './e2e' }",
      'app/page.tsx': '',
      '.github/pull_request_template.md': 'ours',
      '.github/workflows/ci.yml': 'steps:\n  - uses: actions/checkout@v4\n  - run: pnpm tsc --noEmit && pnpm test && pnpm exec prettier --check .\n',
    })
    /** @type {string[]} */
    const out = []
    init(root, { log: (s) => out.push(s) })
    for (const f of ['quality/guard.mjs', 'quality/supply-chain.sh', '.github/workflows/quality-guard.yml', '.github/zizmor.yml', 'test/setup/require-assertions.ts', 'e2e/layout.spec.ts', 'quality/pages.json', 'docs/design-notes/TEMPLATE.md'])
      assert.ok(readFileSync(join(root, f)), f)
    assert.equal(readFileSync(join(root, '.github/pull_request_template.md'), 'utf8'), 'ours')
    assert.match(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'), /^minimumReleaseAge: 10080$/m)
    assert.match(readFileSync(join(root, 'vitest.config.ts'), 'utf8'), /require-assertions/)
    assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /^\.tools\/$/m)
    const concerns = loadChecks(root).map((c) => c.concern)
    assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.check, 'prettier --check . && pnpm run lint && tsc --noEmit && pnpm run test')
    for (const c of ['check-contract', 'types', 'format', 'unit-tests', 'not-loosened', 'pins', 'cves', 'hollow-tests', 'layout', 'a11y', 'pr-template'])
      assert.ok(concerns.includes(c), c)
    assert.match(out.join('\n'), /pin 1 actions/)
    // One file per layer, so layers installed in separate PRs never touch the same file.
    for (const layer of ['existing', 'contract', 'guard', 'supply', 'tests', 'ui', 'docs']) assert.ok(readFileSync(join(root, `quality/checks/${layer}.json`)), layer)
    const planted = ['existing', 'guard', 'supply', 'tests'].flatMap((l) => JSON.parse(readFileSync(join(root, `quality/canaries/${l}.json`), 'utf8')).canaries)
    assert.deepEqual(planted.map((c) => c.name).sort(), ['committed secret', 'hollow test', 'lint suppression', 'new known vulnerability', 'skipped test', 'type error', 'unpinned action'])
  })

  it('applies only the shared layers to a Python repo', () => {
    const root = repo({ 'pyproject.toml': '' })
    init(root, { log: () => {} })
    const checks = loadChecks(root)
    assert.ok(!checks.some((c) => c.concern === 'hollow-tests'))
    assert.ok(checks.some((c) => c.concern === 'not-loosened'))
  })
})

describe('report', () => {
  const check = { concern: 'types', tool: 'tsc', runs: 'every push', canaries: ['type error'] }
  it('says proven only when the canary was caught, and loudly when it was not', () => {
    assert.match(cell(check, new Map([['type error', { name: 'type error', caught: true, result: 'caught' }]])), /^✅ .*proven red by type error/)
    assert.match(cell(check, new Map([['type error', { name: 'type error', caught: false, result: 'stayed green' }]])), /^⚠️ .*stayed green/)
    assert.match(cell(check, new Map()), /^☑️/)
    assert.equal(cell(undefined, new Map()), '—')
  })
  it('draws one row per concern and one column per repo', () => {
    const md = render([
      { name: 'a', kit: { checks: [check] }, results: [{ name: 'type error', caught: true, result: 'caught', pr: 'https://x/1' }] },
      { name: 'b', kit: { checks: [] }, results: [] },
    ])
    assert.equal(md.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Area')).length, STANDARD.length)
    assert.match(md, /\[type error\]\(https:\/\/x\/1\)/)
    assert.match(md, /\*\*a:\*\* 1 of \d+ checks in place, 1 proven/)
    assert.match(md, /all 1 canaries run were caught/)
    assert.match(md, /\*\*b:\*\* 0 of \d+ checks in place, 0 proven red by a canary; no canary run recorded yet/)
  })
})

describe('canaries', () => {
  it('names the CI job that must turn red', async () => {
    const { jobName } = await import('../lib/canary-templates.mjs')
    const root = repo({ '.github/workflows/ci.yml': 'jobs:\n  check:\n    name: format · lint · typecheck\n    steps:\n      - run: pnpm tsc --noEmit\n  e2e:\n    steps:\n      - run: pnpm test:e2e\n' })
    assert.equal(jobName(root, /\btsc\b/), 'format · lint · typecheck')
    assert.equal(jobName(root, /test:e2e/), 'e2e')
    assert.equal(jobName(root, /nothing/), undefined)
  })

  it('forgets one recorded vulnerability and keeps the count right', () => {
    const root = repo({ 'quality/osv-known.txt': formatKnown(['a@1 GHSA-1', 'b@2 GHSA-2']) })
    plant(root, { name: 'x', check: 'c', expect: '', file: 'quality/osv-known.txt', forgetKnown: true })
    const text = readFileSync(join(root, 'quality/osv-known.txt'), 'utf8')
    assert.deepEqual(readKnown(text), ['b@2 GHSA-2'])
    assert.match(text, /^# count: 1$/m)
  })

  it('plants each kind of change and refuses a stale one', () => {
    const root = repo({ 'a.ts': 'one\ntwo\n' })
    plant(root, { name: 'x', check: 'c', expect: '', file: 'a.ts', replace: ['one', 'uno'] })
    assert.equal(readFileSync(join(root, 'a.ts'), 'utf8'), 'uno\ntwo\n')
    plant(root, { name: 'x', check: 'c', expect: '', file: 'a.ts', deleteLine: '^two$' })
    assert.equal(readFileSync(join(root, 'a.ts'), 'utf8'), 'uno\n')
    plant(root, { name: 'x', check: 'c', expect: '', file: 'new/b.ts', create: 'b' })
    assert.equal(readFileSync(join(root, 'new/b.ts'), 'utf8'), 'b')
    plant(root, { name: 'x', check: 'c', expect: '', file: 'a.ts', secret: true })
    assert.match(readFileSync(join(root, 'a.ts'), 'utf8'), /ghp_[0-9a-f]{36}/)
    assert.throws(() => plant(root, { name: 'x', check: 'c', expect: '', file: 'a.ts', replace: ['nope', 'x'] }), /no longer holds/)
  })

  it('reads check runs and waits only for the job that must turn red', () => {
    const runs = parseCheckRuns(JSON.stringify({ check_runs: [
      { name: 'PR title', status: 'completed', conclusion: 'success', html_url: 'u1' },
      { name: 'e2e', status: 'in_progress', conclusion: null, html_url: 'u2' },
      { name: 'unit', status: 'completed', conclusion: 'failure', html_url: 'u3' },
    ] }))
    assert.deepEqual(runs.map((r) => r.bucket), ['pass', 'pending', 'fail'])
    assert.equal(settled(runs, /^unit$/), true)
    assert.equal(settled(runs, /^e2e$/), false)
    assert.equal(settled(runs.filter((r) => r.name !== 'e2e'), /^lint$/), false)
    assert.equal(settled(runs.filter((r) => r.name !== 'e2e'), /^lint$/, true), true)
    assert.deepEqual(parseCheckRuns('not json'), [])
  })

  it('records a canary that no longer fits as broken and runs the rest', () => {
    const root = repo({
      'a.ts': 'one\n',
      'quality/canaries/x.json': JSON.stringify({ canaries: [
        { name: 'stale', check: 'c', expect: 'x', file: 'a.ts', replace: ['nope', 'x'], run: 'false' },
        { name: 'works', check: 'c', expect: 'boom', file: 'a.ts', append: 'two\n', run: 'echo boom; exit 1' },
      ] }),
    })
    const g = (/** @type {string[]} */ a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root })
    g(['init', '-q']); g(['add', '-A']); g(['commit', '-qm', 'x'])
    const results = canaries(root, { log: () => {} })
    assert.deepEqual(results.map((r) => [r.name, r.caught, r.result.split(':')[0]]), [['stale', false, 'canary broken'], ['works', true, 'caught']])
  })
})
