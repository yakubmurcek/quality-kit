// @ts-check
/** What a repository is made of: the facts `qk init` decides from. Reads files only, never runs the project. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/** @param {string} path */
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** @param {string} root */
export function packageManager(root) {
  if (existsSync(join(root, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(root, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(root, 'bun.lock')) || existsSync(join(root, 'bun.lockb'))) return 'bun'
  if (existsSync(join(root, 'package-lock.json'))) return 'npm'
  return existsSync(join(root, 'package.json')) ? 'npm' : undefined
}

/** @param {string} root @param {string[]} names */
const firstFile = (root, names) => names.find((n) => existsSync(join(root, n)))

/**
 * @param {string} root
 * @returns {{
 *   stack: 'ts' | 'js' | 'python' | 'unknown', packageManager?: string, framework?: string,
 *   unitTests?: string, vitestConfig?: string, e2e?: string, e2eDir?: string, linters: string[],
 *   database?: string, workflows: string[], hasTypeScript: boolean, hasPython: boolean
 * }}
 */
export function detect(root) {
  const pkg = readJson(join(root, 'package.json'))
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies }
  const has = (/** @type {string} */ name) => Object.hasOwn(deps, name)
  const hasTypeScript = existsSync(join(root, 'tsconfig.json')) || has('typescript')
  const hasPython = ['pyproject.toml', 'requirements.txt', 'setup.py'].some((f) => existsSync(join(root, f)))
  const stack = pkg ? (hasTypeScript ? 'ts' : 'js') : hasPython ? 'python' : 'unknown'

  const vitestConfig = firstFile(root, ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs'])
  const playwrightConfig = firstFile(root, ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs'])
  let e2eDir
  if (playwrightConfig) {
    const m = /testDir:\s*['"]([^'"]+)['"]/.exec(readFileSync(join(root, playwrightConfig), 'utf8'))
    e2eDir = (m?.[1] ?? 'tests').replace(/^\.\//, '')
  }
  const linters = [
    has('@biomejs/biome') && 'biome',
    has('eslint') && 'eslint',
    has('prettier') && 'prettier',
    has('knip') && 'knip',
    has('jscpd') && 'jscpd',
  ].filter((x) => typeof x === 'string')

  const wfDir = join(root, '.github/workflows')
  const workflows = existsSync(wfDir) ? readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)) : []

  return {
    stack,
    packageManager: packageManager(root),
    framework: has('next') ? 'next' : has('@remix-run/react') ? 'remix' : has('vite') ? 'vite' : has('expo') ? 'expo' : undefined,
    unitTests: has('vitest') ? 'vitest' : has('jest') ? 'jest' : undefined,
    vitestConfig,
    e2e: playwrightConfig ? 'playwright' : undefined,
    e2eDir,
    linters,
    database: existsSync(join(root, 'supabase/migrations')) ? 'supabase' : has('prisma') ? 'prisma' : has('drizzle-orm') ? 'drizzle' : undefined,
    workflows,
    hasTypeScript,
    hasPython,
  }
}

/**
 * The Next.js App Router pages anyone can open without data: no dynamic segment, no api, no admin.
 * @param {string} root
 * @returns {{path: string, name: string}[]}
 */
export function nextPublicPages(root) {
  const app = ['app', 'src/app'].map((d) => join(root, d)).find((d) => existsSync(d))
  if (!app) return []
  /** @type {string[]} */
  const found = []
  const walk = (/** @type {string} */ dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        if (/^\[|^api$|^admin$|^_|^@/.test(name)) continue
        walk(path)
      } else if (/^page\.(tsx|jsx|ts|js|mdx)$/.test(name)) found.push(relative(app, dir))
    }
  }
  walk(app)
  return found
    .map((dir) => `/${dir.split('/').filter((seg) => !/^\(.*\)$/.test(seg)).join('/')}`)
    .sort()
    .map((path) => ({ path, name: path === '/' ? 'home' : path.slice(1).replaceAll('/', ' › ') }))
}

/**
 * Every `uses:` in the workflows that is not pinned to a 40-character commit SHA.
 * @param {string} root
 * @returns {string[]} `file:line uses`
 */
export function unpinnedActions(root) {
  const dir = join(root, '.github/workflows')
  if (!existsSync(dir)) return []
  const out = []
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    const lines = readFileSync(join(dir, file), 'utf8').split('\n')
    for (const [i, line] of lines.entries()) {
      const m = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/.exec(line)
      if (m?.[1] && !m[1].startsWith('./') && !/@[0-9a-f]{40}$/.test(m[1])) out.push(`${file}:${i + 1} ${m[1]}`)
    }
  }
  return out
}
