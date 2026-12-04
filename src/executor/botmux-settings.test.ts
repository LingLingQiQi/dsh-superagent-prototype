/**
 * BotmuxExecutor governance migration (009 §5.7 / §8 P4).
 *
 * P1 read dispatch config (bot/workingDir/maxConcurrent/allowedActors/confirmedActors) from provisional env-vars in
 * runtime.ts. P4 moves it into the hot-reload Settings schema: `settings.dispatch.botmux` for bot/workingDir/maxConcurrent,
 * reusing the existing `policy.sources[feishu|desktop].allowed` for admission and Task 15's `confirmDispatch`/`confirmed`
 * for the first-dispatch gate. `botmuxHostConfig(store)` derives the BotmuxExecutor host fields from `store.settings()`,
 * which reads fresh on every call, so a dispatch-settings change hot-reloads without a restart.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { botmuxHostConfig } from './botmux.ts'
import { SettingsSchema, type Settings } from '../policy.ts'

/** A store stub whose `settings()` returns Settings parsed from a partial override (defaults fill the rest). */
function storeWith(partial: Record<string, unknown>): { settings(): Settings } {
  return { settings: () => SettingsSchema.parse(partial) as Settings }
}

describe('BotmuxExecutor reads governance from Settings (not env-vars) (009 §5.7/§8 P4)', () => {
  it('derives bot/workingDir/maxConcurrent from settings.dispatch.botmux', () => {
    const cfg = botmuxHostConfig(storeWith({ dispatch: { botmux: { bot: 'cli_x', workingDir: '/repo', maxConcurrent: 5 } } }))
    expect(cfg).toMatchObject({ bot: 'cli_x', workingDir: '/repo', maxConcurrent: 5 })
  })

  it('admission allowedActors comes from policy.sources[feishu|desktop].allowed (reuses the existing field)', () => {
    const cfg = botmuxHostConfig(storeWith({ policy: { sources: { feishu: { allowed: [{ id: 'ou_me' }] }, desktop: { allowed: [{ id: 'desk_1' }] } } } }))
    expect(cfg.allowedActors.has('ou_me')).toBe(true)
    expect(cfg.allowedActors.has('desk_1')).toBe(true)
  })

  it('confirmedActors comes from policy.sources[id].confirmed where confirmDispatch=enforce', () => {
    const cfg = botmuxHostConfig(storeWith({ policy: { sources: { feishu: { confirmDispatch: 'enforce', confirmed: [{ id: 'ou_me' }] } } } }))
    expect(cfg.confirmedActors.has('ou_me')).toBe(true)
  })

  it('does NOT confirm an actor when confirmDispatch is off (default), even if listed in confirmed', () => {
    const cfg = botmuxHostConfig(storeWith({ policy: { sources: { feishu: { confirmed: [{ id: 'ou_me' }] } } } }))
    expect(cfg.confirmedActors.has('ou_me')).toBe(false)
  })

  it('NO BOTMUX_* env-var reads remain in runtime.ts (P1 provisional replaced)', () => {
    const src = readFileSync(new URL('../app/runtime.ts', import.meta.url), 'utf8')
    expect(src).not.toMatch(/BOTMUX_(ALLOWED_ACTORS|CONFIRMED_ACTORS|MAX_CONCURRENT|BOT|WORKING_DIR)/)
  })
})
