import { describe, it, expect } from 'vitest'
import { readFile, rm } from 'node:fs/promises'
import { BotmuxCli, writePromptFile, type BotmuxRunner } from './botmux-cli.ts'

const runner =
  (responses: string[], exits: number[] = []): BotmuxRunner => {
    let i = 0
    return async () => ({ stdout: responses[i] ?? '', exitCode: exits[i++] ?? 0 })
  }

describe('BotmuxCli.runSession', () => {
  it('parses a created headless session and trigger id', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({
      ok: true, created: { headlessId: 'hl_1', sessionId: 'sess_1' },
      trigger: { ok: true, triggerId: 'trg_1', action: 'queued' },
    })]))
    const r = await cli.runSession({ bot: 'cli_app', workingDir: '/repo', promptFile: '/p.txt' })
    expect(r).toEqual({ ok: true, headlessId: 'hl_1', sessionId: 'sess_1', triggerId: 'trg_1' })
  })

  it('returns ok:false on a pre-dispatch botmux error', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false, error: 'no online botmux daemon; run botmux start first' })]))
    const r = await cli.runSession({ bot: 'b', workingDir: '/r', promptFile: '/p' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('no online botmux daemon')
  })

  it('surfaces the trigger-dispatch error from body.trigger.error (no top-level error)', async () => {
    // botmux emits {ok:false, created, trigger:{...,error}} when trigger dispatch fails — there is NO top-level `error`.
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false, created: { headlessId: 'h', sessionId: 's' }, trigger: { ok: false, error: 'dispatch failed: rate limited' } })]))
    const r = await cli.runSession({ bot: 'b', workingDir: '/r', promptFile: '/p' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('dispatch failed: rate limited')
  })

  it('builds argv with --bot --working-dir --prompt-file --json and optional --title', async () => {
    const seen: string[][] = []
    const cli = new BotmuxCli(async (argv) => { seen.push(argv); return { stdout: JSON.stringify({ ok: true, created: { headlessId: 'h', sessionId: 's' }, trigger: { triggerId: 't' } }), exitCode: 0 } })
    await cli.runSession({ bot: 'b', workingDir: '/w', title: 'T', promptFile: '/p' })
    expect(seen[0]).toEqual(['botmux', 'headless', 'run', '--bot', 'b', '--working-dir', '/w', '--prompt-file', '/p', '--json', '--title', 'T'])
  })
})

describe('BotmuxCli.result', () => {
  it('parses completed state and output content', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ state: 'completed', output: { content: 'done' } })]))
    expect(await cli.result('hl_1', 'trg_1')).toEqual({ state: 'completed', output: 'done' })
  })

  it('reads stdout JSON even when botmux exits 1 on failed', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ state: 'failed', error: 'boom' })], [1]))
    expect(await cli.result('hl_1')).toEqual({ state: 'failed', error: 'boom' })
  })

  it('returns not_found when stdout is not JSON', async () => {
    const cli = new BotmuxCli(runner(['oops'], [2]))
    const r = await cli.result('hl_1')
    expect(r.state).toBe('not_found')
  })

  it('treats {ok:false, error} (no state) as not_found and keeps the error', async () => {
    // a missing local headless record prints {ok:false, error} with NO `state` field — must not be mistaken for running.
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false, error: 'headless session not found: hl_x' })], [1]))
    const r = await cli.result('hl_x')
    expect(r.state).toBe('not_found')
    expect(r.error).toContain('headless session not found: hl_x')
  })
})

describe('BotmuxCli.send', () => {
  it('parses a queued follow-up trigger', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: true, trigger: { triggerId: 'trg_2', action: 'queued' } })]))
    const r = await cli.send({ headlessId: 'hl_1', promptFile: '/p' })
    expect(r).toEqual({ ok: true, headlessId: 'hl_1', sessionId: 'hl_1', triggerId: 'trg_2' })
  })
})

describe('BotmuxCli.publish', () => {
  it('builds argv with --create-group --name and returns the chat id', async () => {
    const seen: string[][] = []
    const cli = new BotmuxCli(async (argv) => { seen.push(argv); return { stdout: JSON.stringify({ ok: true, sessionId: 's', chatId: 'oc_group' }), exitCode: 0 } })
    const r = await cli.publish({ sessionId: 's', name: 'task: build login' })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.chatId).toBe('oc_group')
    expect(seen[0]).toEqual(['botmux', 'session', 'publish', 's', '--create-group', '--name', 'task: build login', '--json'])
  })

  it('returns ok:false when botmux reports no chat id', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false })]))
    const r = await cli.publish({ sessionId: 's', name: 'task: x' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('no chat id')
  })
})

describe('writePromptFile', () => {
  it('writes text to a fresh temp file', async () => {
    const path = await writePromptFile('hello')
    expect(await readFile(path, 'utf8')).toBe('hello')
    await rm(path, { force: true })
  })
})
