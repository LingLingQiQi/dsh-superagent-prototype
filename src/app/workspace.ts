/**
 * Multi-project workspace grouping (009 §5.6 / §8 P4).
 *
 * A dsh Workspace entity is a thin bookmark — it does not store skills or config itself. Grouping is therefore by the
 * session's creation `cwd` alone: one workspace per project root. `sessions.ensure` already registers each cwd as a
 * workspace via `ctx.workspaceRegistry.create(cwd)` (sessions.ts); this view-layer helper groups live sessions by that
 * same cwd so the dsh-desktop sidebar (`workspace.list`/`workspace.follow` RPC) can render one project group per root.
 *
 * Per-project skills are NOT stored on the workspace: dev-ticket skills are discovered from the project cwd by botmux's
 * `discoverProjectSkills(workingDir)` (`<cwd>/.agents/skills` + `<cwd>/.botmux/skills`); office-worker skills come from
 * the prototype skill scope (sessions.ts) + bundled skills. `AGENTS.md` is read by the dsh-system-prompt package.
 */
export interface WorkspaceGroup {
  /** The workspace identity the sidebar/RPC keys on: the project `cwd`, or `'ungrouped'` when a session has no cwd. */
  readonly workspaceId: string
  /** The project root this group was derived from, or `null` for sessions created without a cwd. */
  readonly cwd: string | null
  /** Live session ids whose creation cwd is this group's `cwd`, in insertion order. */
  readonly sessionIds: string[]
}

/**
 * Group sessions by their creation `cwd` (one group per project root). Sessions with no `cwd` fall into a single
 * `null`-cwd group (`workspaceId: 'ungrouped'`) rather than being dropped, so the sidebar can still surface them.
 * For a real cwd the `workspaceId` equals that cwd, so a consumer can feed it straight to cwd-based discovery.
 */
export function groupSessionsByWorkspace(sessions: Iterable<{ id: string; header: { cwd?: string } }>): WorkspaceGroup[] {
  const byCwd = new Map<string | null, WorkspaceGroup>()
  for (const session of sessions) {
    const cwd = session.header.cwd ?? null
    let group = byCwd.get(cwd)
    if (!group) {
      group = { workspaceId: cwd ?? 'ungrouped', cwd, sessionIds: [] }
      byCwd.set(cwd, group)
    }
    group.sessionIds.push(session.id)
  }
  return [...byCwd.values()]
}
