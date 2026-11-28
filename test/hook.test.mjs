// @ts-check
// The personal pre-push hook: blocks a real `git push` of a loosened change, lets every other command through.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const HOOK = join(import.meta.dirname, '..', 'personal', 'claude-pre-push.sh')

/** A repo whose branch skips a test, compared with origin/main (a local ref here). */
function loosenedRepo() {
  const root = mkdtempSync(join(tmpdir(), 'qk-hook-'))
  const repo = join(root, 'app')
  mkdirSync(join(repo, 'test'), { recursive: true })
  const git = (/** @type {string[]} */ a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo })
  git(['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'test/a.test.ts'), "it('x', () => expect(1).toBe(1))\n")
  git(['add', '-A'])
  git(['commit', '-qm', 'base'])
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  writeFileSync(join(repo, 'test/a.test.ts'), "it.skip('x', () => expect(1).toBe(1))\n")
  git(['commit', '-qam', 'skip'])
  return { root, repo }
}

/** @param {string} command @param {string} cwd */
const run = (command, cwd) =>
  spawnSync('bash', [HOOK], { input: JSON.stringify({ tool_input: { command }, cwd }), encoding: 'utf8' }).status

describe('pre-push hook', () => {
  const { root, repo } = loosenedRepo()
  it('blocks a push of a loosened change, however it is written', () => {
    for (const c of ['git push', 'git push origin HEAD', '/usr/bin/git push', 'git --no-pager push', 'ls && git push'])
      assert.equal(run(c, repo), 2, c)
    assert.equal(run('cd app && git push', root), 2)
    assert.equal(run(`git -C ${repo} push`, root), 2)
  })
  it('lets other commands through, push mentioned or not', () => {
    for (const c of ['git status', 'git stash push -m x', 'git commit -m "run git push again"', 'echo git push'])
      assert.equal(run(c, repo), 0, c)
  })
  it('blocks a push it cannot follow into its folder', () => {
    assert.equal(run('cd nowhere && git push', root), 2)
  })
})
