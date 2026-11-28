#!/usr/bin/env node
// @ts-check
/**
 * Known vulnerabilities may only go down. Reads osv-scanner's JSON on stdin and compares each finding
 * (package@version + advisory id) with quality/osv-known.txt, the list on record when the kit was installed.
 * A finding not on the list fails: a dependency change brought it in, or a new advisory hit what is installed.
 * Fix it by upgrading; adding it to the list loosens a check (the guard asks for a Quality-exception line).
 *
 *     osv-scanner scan source --format json --lockfile pnpm-lock.yaml | node quality/osv-ratchet.mjs [--write]
 *
 * --write rewrites the list from today's findings (on install, or after fixes, to shrink it).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const LIST = join(import.meta.dirname, 'osv-known.txt')

/** @param {any} report osv-scanner's JSON @returns {string[]} sorted `name@version ID` lines */
export function findings(report) {
  const out = new Set()
  for (const result of report.results ?? [])
    for (const p of result.packages ?? [])
      for (const v of p.vulnerabilities ?? []) out.add(`${p.package.name}@${p.package.version} ${v.id}`)
  return [...out].sort()
}

/** @param {string} text */
export const readKnown = (text) => text.split('\n').filter((l) => l.trim() && !l.startsWith('#'))

/** @param {string[]} known */
export const formatKnown = (known) =>
  `# Known vulnerabilities on record (quality/osv-ratchet.mjs). Only remove lines; a new one fails the check.\n# count: ${known.length}\n${known.join('\n')}\n`

/** @param {string[]} found @param {string[]} known */
export function compare(found, known) {
  const k = new Set(known)
  const f = new Set(found)
  return { added: found.filter((x) => !k.has(x)), fixed: known.filter((x) => !f.has(x)) }
}

function main() {
  const found = findings(JSON.parse(readFileSync(0, 'utf8') || '{}'))
  if (process.argv.includes('--write')) {
    writeFileSync(LIST, formatKnown(found))
    console.log(`osv: ${found.length} known vulnerabilities written to quality/osv-known.txt`)
    return 0
  }
  const text = existsSync(LIST) ? readFileSync(LIST, 'utf8') : ''
  const known = readKnown(text)
  const count = Number(/^# count: (\d+)$/m.exec(text)?.[1] ?? -1)
  if (count !== known.length) {
    console.log(`osv: quality/osv-known.txt says count ${count} but lists ${known.length}; fix the count line`)
    return 1
  }
  const { added, fixed } = compare(found, known)
  if (fixed.length) console.log(`osv: ${fixed.length} on the list are gone; shrink it with --write:\n  ${fixed.join('\n  ')}`)
  if (added.length) {
    console.log(`osv: ${added.length} new known vulnerabilities (upgrade the package):\n  ${added.join('\n  ')}`)
    return 1
  }
  console.log(`osv: no new known vulnerability (${found.length} found, ${known.length} on record)`)
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main())
