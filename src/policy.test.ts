import { describe, it, expect } from 'vitest'
import { settingsPolicy } from './policy.ts'
import type { Settings } from './policy.ts'
import type { ActorRef, SourceScope, Thread, Ticket, Trigger } from './core/index.ts'

/**
 * Office ingress auto-accept regression (spec §5.7 / §8 P3).
 *
 * Office triggers reach Eval/Policy with no source-specific gate: `policy.gate` uses `trigger.actor.source`
 * only as a map key into `policy.sources[source]` (policy.ts:193-194), with no github/feishu/office switch.
 * An allowed office actor who addresses the agent is admitted as `explicit` (policy.ts:197), and under global
 * `eval.mode='auto'` inferred candidates are accepted (policy.ts:212) — provisional until P4 makes acceptMode
 * per-source so office=auto while github stays observe.
 */

/** Minimal office settings: an `office` source policy with the given allowed actors, a global accept mode, and one enabled rule. */
function officeSettings(opts: { mode: 'off' | 'observe' | 'auto'; allowed: string[] }): Settings {
  return {
    paused: false,
    sources: {},
    policy: {
      rules: [{ id: 'rule-1', name: 'Rule one', enabled: true, instruction: 'do work' }],
      sources: { office: { allowed: opts.allowed.map(id => ({ id })) } },
    },
    eval: { mode: opts.mode, timeoutSeconds: 120, model: null },
    executor: { model: null, maxWorkers: 1, directory: '', prepare: '', blockedCommands: [] },
  } as unknown as Settings
}

/** A stub SourceScope that listens to and observes every trigger, so the admission path is reachable. */
function sourcesStub(): SourceScope {
  return { scope: () => ({ listened: true, observed: true }) } as unknown as SourceScope
}

/** An office Trigger from the given actor, optionally addressing the agent. */
function officeTrigger(opts: { actor: string; addressed?: 'mention' | 'direct' }): Trigger {
  return {
    id: 'tr_office',
    source: 'office',
    threads: [],
    actor: { source: 'office', id: opts.actor },
    human: true,
    addressed: opts.addressed,
    at: '',
    text: '',
    meta: {},
  } as unknown as Trigger
}

/** A minimal Thread with no subscriptions, so `participating` is false and the follow-up path is not taken. */
function threadStub(): Thread {
  return { subscriptions: [], context: [] } as unknown as Thread
}

/** No prior tickets. */
function ticketsStub(): Ticket[] {
  return [] as unknown as Ticket[]
}

describe('office ingress auto-accept (spec §5.7 / §8 P3)', () => {
  it('admits an allowed office actor as explicit under eval.mode=auto', () => {
    const policy = settingsPolicy(officeSettings({ mode: 'auto', allowed: ['ou_me'] }), sourcesStub())
    const gate = policy.gate(officeTrigger({ actor: 'ou_me', addressed: 'mention' }), threadStub(), ticketsStub())
    expect(gate.admissible).toBe(true)
    expect((gate as { strength?: string }).strength).toBe('explicit')
  })

  it('has no source-specific gate blocking office (P1 risk (k) confirmed benign)', () => {
    // policy.gate uses trigger.actor.source only as a map key; no github/feishu/office switch throws.
    const policy = settingsPolicy(officeSettings({ mode: 'auto', allowed: ['ou_me'] }), sourcesStub())
    expect(() => policy.gate(officeTrigger({ actor: 'ou_me' }), threadStub(), ticketsStub())).not.toThrow()
  })

  it('admits inferred under eval.mode=auto via the inherit fallback (Task 15 per-source acceptMode landed)', () => {
    // office sets no acceptMode → defaults 'inherit' → sourceAcceptMode returns the global eval.mode='auto'.
    // Per-source acceptMode (Task 15) now lets office=auto while github stays observe; this exercises the inherit fallback.
    const policy = settingsPolicy(officeSettings({ mode: 'auto', allowed: [] }), sourcesStub())
    expect(policy.admitsInferred('office', ['rule-1'])).toBe(true)
  })
})

/**
 * Per-source acceptMode + dispatch-confirmation gate (009 §5.7).
 * Resolves the P3 provisional tension: global eval.mode=auto letting github inferred through, by making
 * acceptMode per-source (office=auto, github=observe) and adding a first-dispatch confirmDispatch gate.
 */

/** A stub SourceScope that listens to and observes every trigger, reused across the per-source tests. */
const src: SourceScope = sourcesStub()

/** Deep-merge a partial override into a base object (arrays replaced, objects merged). */
function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  if (override === null || override === undefined) return base
  const result: Record<string, unknown> = { ...base }
  for (const key of Object.keys(override)) {
    const b = base[key], o = override[key]
    result[key] = b && typeof b === 'object' && !Array.isArray(b) && o && typeof o === 'object' && !Array.isArray(o)
      ? deepMerge(b as Record<string, unknown>, o as Record<string, unknown>)
      : o
  }
  return result
}

/** A full valid Settings with one enabled rule 'r1', deep-merged with a partial override. */
const baseSettings = {
  paused: false,
  sources: {},
  policy: { rules: [{ id: 'r1', name: 'R1', enabled: true, instruction: 'do' }], sources: {} },
  eval: { mode: 'observe', timeoutSeconds: 120, model: null },
  executor: { model: null, maxWorkers: 1, directory: '', prepare: '', blockedCommands: [] },
} as unknown as Settings

/** Build a Settings by deep-merging a (nested) partial into a valid default with rule 'r1' enabled. */
function s(partial: Record<string, unknown>): Settings {
  return deepMerge(baseSettings as Record<string, unknown>, partial) as unknown as Settings
}

describe('per-source acceptMode (009 §5.7; resolves P3 provisional (r))', () => {
  it('admits inferred feishu under sources.feishu.acceptMode=auto even if global eval.mode=observe', () => {
    const p = settingsPolicy(s({ eval: { mode: 'observe' }, policy: { sources: { feishu: { acceptMode: 'auto', allowed: [{ id: 'ou_me' }] }, github: { acceptMode: 'observe', allowed: [] } } } }), src)
    expect(p.admitsInferred('feishu', ['r1'])).toBe(true)
  })
  it('does NOT admit inferred github when sources.github.acceptMode=observe (GitHub unchanged)', () => {
    const p = settingsPolicy(s({ eval: { mode: 'auto' }, policy: { sources: { github: { acceptMode: 'observe' } } } }), src)
    expect(p.admitsInferred('github', ['r1'])).toBe(false)
  })
  it('falls back to global eval.mode when acceptMode=inherit (default, backward-compatible)', () => {
    const p = settingsPolicy(s({ eval: { mode: 'auto' }, policy: { sources: { x: { acceptMode: 'inherit' } } } }), src)
    expect(p.admitsInferred('x', ['r1'])).toBe(true)
  })
})

describe('dispatch-confirmation gate confirmDispatch (009 §5.7 first-dispatch)', () => {
  it('enforce + actor not in confirmed → first dispatch requires confirmation', () => {
    const p = settingsPolicy(s({ policy: { sources: { feishu: { confirmDispatch: 'enforce', allowed: [{ id: 'ou_me' }], confirmed: [] } } } }), src)
    expect(p.confirmDispatch('feishu', { source: 'feishu', id: 'ou_me' } as ActorRef)).toBe('required')
  })
  it('enforce + actor in confirmed → auto-confirmed', () => {
    const p = settingsPolicy(s({ policy: { sources: { feishu: { confirmDispatch: 'enforce', allowed: [{ id: 'ou_me' }], confirmed: [{ id: 'ou_me' }] } } } }), src)
    expect(p.confirmDispatch('feishu', { source: 'feishu', id: 'ou_me' } as ActorRef)).toBe('auto')
  })
  it('off (default) → never requires confirmation', () => {
    const p = settingsPolicy(s({ policy: { sources: { feishu: { confirmDispatch: 'off' } } } }), src)
    expect(p.confirmDispatch('feishu', { source: 'feishu', id: 'ou_me' } as ActorRef)).toBe('off')
  })
})

describe('desktop ingress: an unlisted sender is an explicit request (the panel is used by the people at this computer)', () => {
  /** Settings with no Source lists at all, as after a cleared state directory. */
  const empty = (): Settings => officeSettings({ mode: 'observe', allowed: [] })
  const trigger = (source: string, actor: string): Trigger => ({
    id: `tr_${source}`, source, threads: [], actor: { source, id: actor }, human: true, addressed: 'direct', at: '', text: '', meta: {},
  } as unknown as Trigger)
  const gate = (settings: Settings, source: string, actor: string) =>
    settingsPolicy(settings, sourcesStub()).gate(trigger(source, actor), threadStub(), ticketsStub())

  it('admits a desktop message from a sender who is on no list, as an explicit request', () => {
    const result = gate(empty(), 'desktop', 'someone')
    expect(result.admissible).toBe(true)
    expect((result as { strength?: string }).strength).toBe('explicit')
  })

  it('still ignores an unlisted sender on a Source that has no such default', () => {
    const result = gate(empty(), 'office', 'someone')
    expect(result.admissible).toBe(false)
    expect((result as { reason?: string }).reason).toBe('not_a_member')
  })

  it('keeps a listed desktop sender explicit', () => {
    const settings = officeSettings({ mode: 'observe', allowed: [] })
    settings.policy.sources.desktop = { allowed: [{ id: 'alice' }], admission: {} }
    const result = gate(settings, 'desktop', 'alice')
    expect(result.admissible).toBe(true)
    expect((result as { strength?: string }).strength).toBe('explicit')
  })
})
