/**
 * Multi-project workspace grouping (009 §5.6 / §8 P4).
 */
import { describe, it, expect } from 'vitest'
import { groupSessionsByWorkspace } from './workspace.ts'

/** Minimal session shape: a live `Session` exposes `id` and a `header.cwd` (dsh-session `SessionHeader`). */
interface SessionLike { id: string; header: { cwd?: string } }

describe('multi-project workspace grouping (009 §5.6)', () => {
  it('groups sessions by their workspace cwd (one workspace per project root)', () => {
    const sessions: SessionLike[] = [
      { id: 'worker-t1', header: { cwd: '/proj-a' } },
      { id: 'worker-t2', header: { cwd: '/proj-a' } },
      { id: 'worker-t3', header: { cwd: '/proj-b' } },
    ]
    const groups = groupSessionsByWorkspace(sessions)
    expect(groups.map(g => g.cwd)).toEqual(['/proj-a', '/proj-b'])
    expect(groups[0]!.sessionIds).toEqual(['worker-t1', 'worker-t2'])
  })

  it('a session with undefined cwd is grouped under null (not skipped at the grouping layer)', () => {
    const groups = groupSessionsByWorkspace([{ id: 's', header: { cwd: undefined } }])
    expect(groups[0]!.cwd).toBeNull()
    expect(groups[0]!.sessionIds).toEqual(['s'])
  })

  it('keys each group workspaceId by its cwd so cwd-based skill discovery (botmux discoverProjectSkills) can reuse it', () => {
    // 009 §5.6: per-project skills are discovered from the project cwd (<cwd>/.agents/skills, AGENTS.md).
    // Dev tickets run in botmux → discoverProjectSkills(workingDir); keying workspaceId === cwd lets the sidebar
    // feed the same identifier to discovery without an extra lookup.
    const groups = groupSessionsByWorkspace([{ id: 'worker-t1', header: { cwd: '/proj-a' } }])
    expect(groups[0]!.workspaceId).toBe('/proj-a')
  })
})
