/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/**
 * The part of DSH's `agentDefaultModel` service this module reads. The bundle injects the service (see `inject` in
 * `index.ts`); its type is declared by `@deepseek-ai/dsh-agent-default-model`, which is not among this bundle's
 * dependencies, so the property is read through this narrower type.
 */
interface DefaultModelReader { currentSelection(): ModelSelection }
const defaultModel = (ctx: Context): DefaultModelReader =>
  (ctx as unknown as { agentDefaultModel: DefaultModelReader }).agentDefaultModel

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/**
 * A model to seed a new Session with in place of the deployment default, when the default names a model its provider no
 * longer offers, such as one removed from a remote catalog: every request for it fails with a missing-binding error.
 * The first model the provider advertises is used instead.
 * @param ctx - Host context carrying the live LLM registry and the default-model service.
 * @returns the replacement, or `undefined` when the default is still offered, when the provider advertises no model, or
 * when the catalog cannot be read; the Session then follows the deployment default as it always has.
 */
export async function availableDefaultModel(ctx: Context): Promise<ModelSelection | undefined> {
  const current = defaultModel(ctx).currentSelection()
  const offered = await ctx.llm.listModels(current.provider).catch(() => [])
  if (offered.some(model => model.id === current.model)) return undefined
  const first = offered[0]
  return first ? { provider: current.provider, model: first.id } : undefined
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  // A resumed Session keeps the selection it already recorded; nothing is resolved for it.
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  // Without a configured model the Session would follow the deployment default, which may name a model the provider no
  // longer offers; seed an offered model instead so the Session's first request can be made.
  const selected = model ? await resolveRoleModel(ctx, model) : await availableDefaultModel(ctx)
  if (!selected) return
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
