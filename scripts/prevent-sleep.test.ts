import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

describe('prevent-sleep script', () => {
  it('disables system, display, and disk sleep', async () => {
    const script = await readFile(join(here, 'prevent-sleep.sh'), 'utf8')
    expect(script).toMatch(/pmset -a sleep 0/)
    expect(script).toMatch(/displaysleep 0/)
    expect(script).toMatch(/disksleep 0/)
  })

  it('the LaunchAgent runs pmset at load and stays alive', async () => {
    const plist = await readFile(join(here, 'com.dsh-superagent.prevent-sleep.plist'), 'utf8')
    expect(plist).toMatch(/RunAtLoad/)
    expect(plist).toMatch(/KeepAlive/)
    expect(plist).toMatch(/sleep 0/)
  })
})
