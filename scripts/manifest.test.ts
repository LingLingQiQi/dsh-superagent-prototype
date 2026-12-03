import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { resolve } from 'node:path'

// The manifest's sibling repo paths (../deepseek-harness etc.) are relative to the MAIN repo
// root, where the sibling checkouts live. A git worktree is nested under .claude/worktrees/,
// so __dirname/.. (the worktree root) does not reach them. git-common-dir is the shared .git
// dir in the main checkout; its parent is the main repo root in both a main checkout and a
// linked worktree (git returns an absolute common dir inside a worktree, a cwd-relative one
// otherwise — resolve() anchors both correctly).
const mainRoot = resolve(execSync('git rev-parse --git-common-dir', { encoding: 'utf8' }).trim(), '..')

describe('project manifest', () => {
  it('pins known-good commits for dsh, dsh-desktop, botmux', () => {
    const m = JSON.parse(readFileSync(resolve(__dirname, '../manifest.json'), 'utf8'))
    expect(m.repos).toEqual({
      'dsh-superagent-prototype': expect.objectContaining({ path: '.', branch: 'personal-agent' }),
      'deepseek-harness': expect.objectContaining({ pin: expect.any(String), role: 'platform-runtime' }),
      'dsh-desktop': expect.objectContaining({ pin: expect.any(String), role: 'host-shell' }),
      'botmux': expect.objectContaining({ pin: expect.any(String), role: 'dev-execution-backend' }),
    })
  })
  it('every pinned repo path resolves to a sibling directory', () => {
    const m = JSON.parse(readFileSync(resolve(__dirname, '../manifest.json'), 'utf8'))
    for (const [, repo] of Object.entries(m.repos)) {
      if ('path' in repo && repo.path !== '.') {
        expect(() => readFileSync(resolve(mainRoot, repo.path, '.git/HEAD'))).not.toThrow()
      }
    }
  })
})
