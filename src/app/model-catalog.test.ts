import { describe, expect, it } from 'vitest'
import { modelCatalog } from './model-catalog.ts'
import type { Context } from '@deepseek-ai/cordis'

/** A Host context whose LLM registry holds the given providers; one may be told to fail. */
function registry(providers: Record<string, { name: string; models: { id: string; name: string }[]; fail?: boolean }>): Context {
  const context = {
    llm: {
      listProviders: () => Object.entries(providers).map(([id, provider]) => ({ id, name: provider.name })),
      listModels: async (id: string) => {
        const provider = providers[id]
        if (!provider) throw new Error(`unknown provider ${id}`)
        if (provider.fail) throw new Error('catalog unreachable')
        return provider.models.map(model => ({ provider: id, ...model }))
      },
      resolveModelInfo: async (_provider: string, model: string) => ({ reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' }, model }),
    },
  }
  return context as unknown as Context
}

describe('modelCatalog', () => {
  it('groups each provider\'s models and lists the providers that have at least one', async () => {
    const catalog = await modelCatalog(registry({
      traex: { name: 'TraeX', models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] },
      other: { name: 'Other', models: [{ id: 'c', name: 'C' }] },
    }))
    expect(catalog.routableProviders).toEqual(['traex', 'other'])
    expect(catalog.groups.map(group => group.id)).toEqual(['traex', 'other'])
    expect(catalog.groups[0]?.models.map(model => model.id)).toEqual(['a', 'b'])
    expect(catalog.groups[0]?.models[0]?.reasoning?.defaultEffort).toBe('low')
    expect(catalog.failures).toEqual([])
  })

  it('reports a provider whose catalog cannot be read without hiding the other providers', async () => {
    const catalog = await modelCatalog(registry({
      broken: { name: 'Broken', models: [], fail: true },
      traex: { name: 'TraeX', models: [{ id: 'a', name: 'A' }] },
    }))
    expect(catalog.routableProviders).toEqual(['traex'])
    expect(catalog.failures).toEqual([{ id: 'broken', name: 'Broken', message: 'catalog unreachable' }])
  })

  it('leaves out a provider that advertises no model', async () => {
    const catalog = await modelCatalog(registry({
      empty: { name: 'Empty', models: [] },
      traex: { name: 'TraeX', models: [{ id: 'a', name: 'A' }] },
    }))
    expect(catalog.routableProviders).toEqual(['traex'])
    expect(catalog.groups.map(group => group.id)).toEqual(['traex'])
  })
})
