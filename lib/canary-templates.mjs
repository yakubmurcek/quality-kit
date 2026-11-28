// @ts-check
/**
 * The canaries `qk init` writes for each layer: one known-bad change per check, the local command that must fail on
 * it, the text that proves it failed for the right reason, and the CI job that must turn red (for --remote).
 * Every planted file is new and named qk-canary-*, so a canary never depends on the repo's own code.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRatchets } from './init.mjs'

/**
 * The display name of the CI job whose steps match a pattern (`format · lint · typecheck` for /tsc/).
 * @param {string} root @param {RegExp} pattern @returns {string | undefined}
 */
export function jobName(root, pattern) {
  const dir = join(root, '.github/workflows')
  if (!existsSync(dir)) return undefined
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    const text = readFileSync(join(dir, file), 'utf8')
    const jobs = text.split(/\n {2}(?=[\w-]+:\s*\n)/).slice(1)
    for (const job of jobs) {
      if (!pattern.test(job)) continue
      const name = /\n {4}name:\s*['"]?([^'"\n]+)/.exec(job)?.[1]?.trim()
      return name ?? /^([\w-]+):/.exec(job)?.[1]
    }
  }
  return undefined
}

/** Regex-escapes a job name for the canary's `remote` field. @param {string | undefined} s */
const exact = (s) => (s ? `^${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$` : undefined)

/**
 * @param {string} layer
 * @param {import('./init.mjs').Facts} f
 * @param {string} root
 * @returns {import('./canaries.mjs').Canary[]}
 */
export function canariesFor(layer, f, root) {
  const pm = f.packageManager ?? 'npm'
  const exec = pm === 'npm' ? 'npx' : `${pm} exec`
  const testDir = existsSync(join(root, 'tests')) && !existsSync(join(root, 'test')) ? 'tests' : 'test'
  const guard = { run: 'node quality/guard.mjs', remote: '^quality · checks not loosened$' }
  switch (layer) {
    case 'existing':
      return f.hasTypeScript
        ? [{ name: 'type error', check: 'tsc', file: 'qk-canary-type.ts', create: "export const count: number = 'three'\n", run: `${exec} tsc --noEmit`, expect: 'TS2322', remote: exact(jobName(root, /\btsc\b/)) }]
        : []
    case 'guard': {
      /** @type {import('./canaries.mjs').Canary[]} */
      const out = [
        { name: 'skipped test', check: 'guard', file: `${testDir}/qk-canary-skip.test.ts`, create: "import { expect, it } from 'vitest'\n\nit.skip('is skipped instead of fixed', () => {\n  expect(1).toBe(2)\n})\n", expect: 'skips or focuses a test', ...guard },
        { name: 'lint suppression', check: 'guard', file: 'qk-canary-suppress.ts', create: "// @ts-ignore\nexport const value: number = 'not a number'\n", expect: 'adds a suppression', ...guard },
      ]
      const ratchet = findRatchets(root)[0]
      if (ratchet) {
        const m = new RegExp(ratchet.pattern, 'm').exec(readFileSync(join(root, ratchet.file), 'utf8'))
        if (m?.[0] && m[1]) out.push({ name: 'raised ratchet', check: 'guard', file: ratchet.file, replace: [m[0], m[0].replace(/\d+$/, String(Number(m[1]) + 1))], expect: 'raises the ratchet', ...guard })
      }
      return out
    }
    case 'supply':
      return [
        { name: 'unpinned action', check: 'zizmor', file: '.github/workflows/quality-supply-chain.yml', replace: ['actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1', 'actions/checkout@v7'], run: 'quality/supply-chain.sh', expect: 'unpinned-uses', remote: '^quality · supply chain$' },
        { name: 'new known vulnerability', check: 'osv-scanner', file: 'quality/osv-known.txt', forgetKnown: true, run: 'quality/supply-chain.sh', expect: 'new known vulnerabilit', remote: '^quality · supply chain$' },
        { name: 'committed secret', check: 'gitleaks', file: 'qk-canary-secret.ts', secret: true, run: 'quality/supply-chain.sh', expect: 'leaks found', remote: '^quality · supply chain$' },
      ]
    case 'tests':
      return f.unitTests === 'vitest'
        ? [{ name: 'hollow test', check: 'vitest', file: `${testDir}/qk-canary-hollow.test.ts`, create: "import { it } from 'vitest'\n\nit('runs the code but checks nothing', () => {\n  JSON.parse('{}')\n})\n", run: `${exec} vitest run ${testDir}/qk-canary-hollow.test.ts`, expect: 'expected any number of assertion', remote: exact(jobName(root, /vitest|\btest\b/)) }]
        : []
    case 'ui': {
      const css = ['app/globals.css', 'src/app/globals.css', 'styles/globals.css', 'src/index.css'].find((c) => existsSync(join(root, c)))
      return css && f.e2e
        ? [{ name: 'overflowing layout', check: 'Playwright layout', file: css, append: '\n/* qk canary */\nmain::after { content: ""; display: block; width: 1600px; height: 1px; }\n', run: `${exec} playwright test ${f.e2eDir ?? 'e2e'}/layout.spec.ts`, expect: 'scrolls sideways|sticks out', remote: exact(jobName(root, /playwright|test:e2e/)) }]
        : []
    }
    default:
      return []
  }
}
