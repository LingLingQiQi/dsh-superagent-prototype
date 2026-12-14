/**
 * Dev-time mirror of the `session/pre-prompt` waterfall event declared in the local
 * deepseek-harness @deepseek-ai/dsh-api-session-controller (0.2.3-alpha.3+). This prototype pins
 * 0.2.1-alpha.2 for dev, which predates the event; this declaration-merge lets the listener in
 * sessions.ts typecheck. At runtime under dsh-desktop (local dsh) the real declaration applies and
 * these types are erased — it is not a runtime patch.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage, MessageSource } from '@deepseek-ai/dsh-llm'
import type { SessionPromptRequest, SessionPromptValue } from '@deepseek-ai/dsh-api-session-controller'

export interface SessionPrePromptEvent {
  readonly agent: Agent
  readonly message: UserMessage
  readonly request: SessionPromptRequest
  readonly source: MessageSource
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'session/pre-prompt'(event: SessionPrePromptEvent, next: () => Promise<SessionPromptValue>): Promise<SessionPromptValue>
  }
}
