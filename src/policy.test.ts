import { describe, it, expect } from 'vitest'
import { settingsPolicy } from './policy.ts'
import type { Settings } from './policy.ts'
import type { SourceScope, Thread, Ticket, Trigger } from './core/index.ts'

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

  it('PROVISIONAL: global eval.mode=auto also admits inferred — P4 makes acceptMode per-source', () => {
    // Documents the §5.7 tension: today eval.mode is global, so office=auto also lets github inferred through.
    // P4 task 16 adds per-source acceptMode so office=auto while github stays observe.
    const policy = settingsPolicy(officeSettings({ mode: 'auto', allowed: [] }), sourcesStub())
    expect(policy.admitsInferred(['rule-1'])).toBe(true)
  })
})
