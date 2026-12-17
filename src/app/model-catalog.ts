/**
 * The model catalog the panel's model pickers read: every routable model grouped by provider, the deployment default, and
 * the providers whose catalog could not be read.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'

/** One provider's models that can be selected for a role. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelEntry[]
}
/** One selectable model, with the reasoning efforts a role may set for it. */
export interface ModelEntry {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: { efforts: readonly { id: string; name: string; description?: string }[]; defaultEffort?: string }
}
/** A provider whose models could not be listed; its failure does not hide the other providers. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}
export interface ModelCatalog {
  /** The deployment default, when this bundle can read it; the panel then says the default is unavailable. */
  readonly default?: ModelSelection
  /** Providers with at least one model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/**
 * Builds the catalog from the live LLM registry. DSH removed `sessionController.modelCatalog()`; this is the same
 * projection built from the registry services that remain public, so the catalog follows whichever providers are mounted.
 * The deployment default is left empty: the panel picks models per role from `roles`, and reading the default would need a
 * service this bundle does not inject.
 * @param ctx - Host context carrying the live LLM registry.
 * @returns providers with at least one model, and each failed provider's message.
 */
export async function modelCatalog(ctx: Context): Promise<ModelCatalog> {
  const providers = ctx.llm.listProviders()
  const catalog = await Promise.all(providers.map(async provider => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async model => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        const reasoning = resolved.reasoning === undefined ? undefined : {
          efforts: resolved.reasoning.efforts.map(effort => ({
            id: effort.id, name: effort.name,
            ...effort.description === undefined ? {} : { description: effort.description },
          })),
          ...resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort },
        }
        return {
          id: model.id, name: model.name,
          ...model.description === undefined ? {} : { description: model.description },
          ...reasoning === undefined ? {} : { reasoning },
        }
      }))
      return { kind: 'group' as const, group: { id: provider.id, name: provider.name, models: entries } }
    } catch (error) {
      return { kind: 'failure' as const, failure: {
        id: provider.id, name: provider.name, message: error instanceof Error ? error.message : String(error),
      } }
    }
  }))
  const groups = catalog.flatMap(item => item.kind === 'group' ? [item.group] : []).filter(group => group.models.length > 0)
  return {
    routableProviders: groups.map(group => group.id),
    groups,
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}
