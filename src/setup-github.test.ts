import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NO_GITHUB, resolveDeployment } from './deployment.ts'
import type { Machine } from './deployment.ts'
import { verifyEnvironment, workerBin, workerGitConfig, writeEnvironment } from './infra/environment.ts'
import { SetupError } from './setup.ts'

const machine: Machine = {
  stateDir: '/var/superagent', promptMaxChars: { get: () => 100000 }, admissionContextMaxPages: { get: () => 10 },
  admissionContextTimeoutMs: { get: () => 15000 },
} as unknown as Machine

describe('resolveDeployment without a GitHub repository', () => {
  it('resolves with no GitHub account while the GitHub Source is switched off, probing nothing', async () => {
    const probe = vi.fn()
    const deployment = await resolveDeployment(machine, {}, probe, '/usr/bin', false)
    expect(deployment.repository).toBe('')
    expect(deployment.github).toBe(NO_GITHUB)
    expect(probe).not.toHaveBeenCalled()
  })

  it('still requires a repository when the GitHub Source is checked strictly', async () => {
    await expect(resolveDeployment(machine, {}, vi.fn(), '/usr/bin')).rejects.toBeInstanceOf(SetupError)
    await expect(resolveDeployment(machine, {}, vi.fn(), '/usr/bin', true)).rejects.toMatchObject({ code: 'repositoryUnset' })
  })

  it('still requires the CLI once a repository is named, even when not strict', async () => {
    await expect(resolveDeployment(machine, { repository: 'owner/name' }, vi.fn(), '/usr/bin', false))
      .rejects.toMatchObject({ code: 'agentCliUnset' })
  })
})

describe('worker environment without a GitHub account', () => {
  const dirs: string[] = []
  const stateDir = async (): Promise<string> => { const dir = await mkdtemp(join(tmpdir(), 'superagent-env-')); dirs.push(dir); return dir }
  afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

  it('writes no gh shim and no GitHub credential helper', async () => {
    const dir = await stateDir()
    await writeEnvironment({ ...machine, stateDir: dir, repository: '', github: NO_GITHUB }, ['curl'])
    expect(await readdir(workerBin(dir))).toEqual(['curl', 'lark-cli'])
    const config = await readFile(workerGitConfig(dir), 'utf8')
    expect(config).not.toContain('credential "https://github.com"')
    expect(config).toContain('[user]')
    // A blocked command's shim no longer points at a `gh` that is not there.
    expect(await readFile(join(workerBin(dir), 'curl'), 'utf8')).not.toContain('use gh')
  })

  it('binds gh and the credential helper once a GitHub account is configured', async () => {
    const dir = await stateDir()
    await writeEnvironment({ ...machine, stateDir: dir, repository: 'owner/name', github: { cli: '/usr/bin/gh', login: 'agent', noreply: 'a@n' } }, [])
    expect((await readdir(workerBin(dir))).sort()).toEqual(['gh', 'lark-cli'])
    expect(await readFile(workerGitConfig(dir), 'utf8')).toContain('credential "https://github.com"')
  })

  it('verifies nothing against git when no GitHub account is configured', async () => {
    const subprocess = { spawn: vi.fn() } as unknown as Parameters<typeof verifyEnvironment>[1]
    await verifyEnvironment({ github: NO_GITHUB, stateDir: '/var/superagent' }, subprocess, new AbortController().signal)
    expect(subprocess.spawn).not.toHaveBeenCalled()
  })
})
