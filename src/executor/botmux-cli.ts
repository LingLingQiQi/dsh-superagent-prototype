/** Thin wrapper over the `botmux headless` CLI: builds argv, shells out through an injectable runner, parses JSON. */
import { randomUUID } from 'node:crypto'
import { writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Runs `argv` in `cwd` and resolves stdout + exit code; never throws (errors surface as a non-zero exit). */
export type BotmuxRunner = (argv: string[], cwd: string) => Promise<{ stdout: string; exitCode: number }>

/** botmux headless run/result state values (botmux `TriggerResponse.state`). */
export type TriggerState = 'running' | 'completed' | 'failed' | 'interrupted' | 'not_found'

/** A non-blocking launch or follow-up: the headless id, its botmux session id, and the queued trigger id. */
export type DispatchResult = { ok: true; headlessId: string; sessionId: string; triggerId: string } | { ok: false; error: string }

/** Result of binding a headless session to a Feishu group: the Lark chat id (`oc_*`) the user follows, or an error. */
export type PublishResult = { ok: true; chatId: string } | { ok: false; error: string }

/** A polled result: run state, completed output text, or an error message. */
export type PollResult = { state: TriggerState; output?: string; error?: string }

/** `botmux headless run`/`send --json` output: `{ ok, created?, trigger? }`. ok:false carries `error` for pre-dispatch failures, or `trigger.error` for trigger-dispatch failures (no top-level `error`). */
interface RunJson { ok: boolean; error?: string; created?: { headlessId: string; sessionId: string }; trigger?: { triggerId?: string; action?: string; error?: string } }
/** `botmux headless result --json` output: the raw `TriggerResponse`. */
interface ResultJson { state?: string; output?: { content?: string }; error?: string }
/** `botmux session publish --create-group --json` output: `{ ok, sessionId?, chatId?, error? }` (`chatId` is the Lark chat id `oc_*`). */
interface PublishJson { ok: boolean; error?: string; sessionId?: string; chatId?: string }

/**
 * Builds `botmux headless` argv, runs it through `runner`, and parses the `--json` output. Free of the DSH Cordis
 * runtime so it is unit-testable with a fake `runner`; `BotmuxExecutor` adapts `context.subprocess` to `BotmuxRunner`.
 */
export class BotmuxCli {
  constructor(private readonly runner: BotmuxRunner, private readonly bin = 'botmux') {}

  /** Create a headless session and queue `promptFile`'s text as its first turn (non-blocking). */
  async runSession(input: { bot: string; workingDir: string; title?: string; promptFile: string }): Promise<DispatchResult> {
    const argv = [this.bin, 'headless', 'run', '--bot', input.bot, '--working-dir', input.workingDir, '--prompt-file', input.promptFile, '--json']
    if (input.title) argv.push('--title', input.title)
    const { stdout } = await this.runner(argv, input.workingDir)
    const body = this.parse<RunJson>(stdout)
    if (body?.ok && body.created?.headlessId && body.trigger?.triggerId) {
      return { ok: true, headlessId: body.created.headlessId, sessionId: body.created.sessionId, triggerId: body.trigger.triggerId }
    }
    return { ok: false, error: body?.error ?? body?.trigger?.error ?? 'botmux headless run returned no session' }
  }

  /** Poll a headless session's latest trigger (or `triggerId`) for its result. */
  async result(headlessId: string, triggerId?: string): Promise<PollResult> {
    const argv = [this.bin, 'headless', 'result', headlessId, '--json']
    if (triggerId) argv.push('--trigger-id', triggerId)
    const { stdout } = await this.runner(argv, process.cwd())
    const body = this.parse<ResultJson>(stdout)
    if (!body?.state) return { state: 'not_found', error: body?.error ?? 'botmux headless result returned no state' }
    return { state: body.state as TriggerState, output: body.output?.content, error: body.error }
  }

  /** Queue a follow-up turn on an existing headless session (non-blocking). */
  async send(input: { headlessId: string; promptFile: string }): Promise<DispatchResult> {
    const argv = [this.bin, 'headless', 'send', '--session', input.headlessId, '--prompt-file', input.promptFile, '--json']
    const { stdout } = await this.runner(argv, process.cwd())
    const body = this.parse<RunJson>(stdout)
    if (body?.ok && body.trigger?.triggerId) {
      return { ok: true, headlessId: input.headlessId, sessionId: body.created?.sessionId ?? input.headlessId, triggerId: body.trigger.triggerId }
    }
    return { ok: false, error: body?.error ?? body?.trigger?.error ?? 'botmux headless send returned no trigger' }
  }

  /** Create the Feishu group for a headless session and bind it, so the session's turns appear in the group the user follows (009 §5.2 step 3). */
  async publish(input: { sessionId: string; name: string }): Promise<PublishResult> {
    const argv = [this.bin, 'session', 'publish', input.sessionId, '--create-group', '--name', input.name, '--json']
    const { stdout } = await this.runner(argv, process.cwd())
    const body = this.parse<PublishJson>(stdout)
    if (body?.ok && body.chatId) return { ok: true, chatId: body.chatId }
    return { ok: false, error: body?.error ?? 'botmux session publish returned no chat id' }
  }

  private parse<T>(stdout: string): T | undefined {
    try { return JSON.parse(stdout) as T } catch { return undefined }
  }
}

/** Writes `text` to a fresh temp file and returns its path, for `--prompt-file`. */
export async function writePromptFile(text: string): Promise<string> {
  const dir = join(tmpdir(), 'dsh-superagent-botmux')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${randomUUID()}.txt`)
  await writeFile(path, text, 'utf8')
  return path
}
