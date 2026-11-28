#!/usr/bin/env node
// @ts-check
/**
 * qk: the quality kit.
 *   qk init [repo] [--layers guard,supply,tests,ui,docs] [--dry-run] [--force]   install the repo layer
 *   qk guard [repo] [--base ref]                       checks-not-loosened guard on your change (personal layer)
 *   qk canaries [repo] [--only name] [--json file] [--remote --base branch]       prove each check turns red
 *   qk report name=repo[:canaries.json] ...           one table, every check, repos side by side
 */
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { canaries } from '../lib/canaries.mjs'
import { init, LAYERS } from '../lib/init.mjs'
import { report } from '../lib/report.mjs'

const [command, ...rest] = process.argv.slice(2)
const flags = new Map()
/** @type {string[]} */
const positional = []
for (let i = 0; i < rest.length; i++) {
  const a = rest[i] ?? ''
  if (!a.startsWith('--')) positional.push(a)
  else if (['--dry-run', '--force', '--remote'].includes(a)) flags.set(a, true)
  else flags.set(a, rest[++i])
}
const repo = resolve(positional[0] ?? '.')

function main() {
  switch (command) {
    case 'init': {
      const layers = flags.get('--layers')?.split(',')
      init(repo, { layers, force: flags.has('--force'), dryRun: flags.has('--dry-run') })
      return 0
    }
    case 'guard': {
      // The kit's own copy, so it works in a team repo that has not adopted the kit (nothing is written there).
      const args = [join(import.meta.dirname, '../layers/common/quality/guard.mjs')]
      if (flags.get('--base')) args.push('--base', flags.get('--base'))
      return spawnSync('node', args, { cwd: repo, stdio: 'inherit' }).status ?? 1
    }
    case 'canaries': {
      const results = canaries(repo, { only: flags.get('--only'), json: flags.get('--json'), remote: flags.has('--remote'), base: flags.get('--base') })
      return results.every((r) => r.caught) ? 0 : 1
    }
    case 'report':
      process.stdout.write(report(positional))
      return 0
    default:
      console.log(`usage: qk init|guard|canaries|report (layers: ${Object.keys(LAYERS).join(', ')}); see README.md`)
      return command ? 1 : 0
  }
}

process.exit(main())
