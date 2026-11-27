/** Query replacement, failure retention, and plugin teardown without timer-based races. */
import { describe, expect, it } from 'vitest'
import { PairingDirectory } from '../src/client/directory.ts'
import type { PairedSession, PairingApi } from '../src/client/api.ts'

const rows: PairedSession[] = [{ sessionId: 'phone', deviceLabel: 'Phone', issuedAt: 1, expiresAt: 2 }]
function api(sessions: PairingApi['sessions']): PairingApi {
  return {
    sessions, origins: async () => ['https://desk.example'],
    mint: async () => { throw new Error('unexpected mint') },
    revoke: async () => { throw new Error('unexpected revoke') },
  }
}

describe('PairingDirectory', () => {
  it('retains previous rows on a failed refresh and clears the error after retry', async () => {
    let fail = false
    const source = new PairingDirectory(api(async () => {
      if (fail) throw new Error('offline')
      return rows
    }), false)
    await source.refresh()
    fail = true
    await source.refresh()
    expect(source.store.getSnapshot()).toMatchObject({ sessions: rows, sessionsError: 'offline', loading: false })
    fail = false
    await source.refresh()
    expect(source.store.getSnapshot().sessionsError).toBeUndefined()
    source.dispose()
  })

  it('ignores an older refresh that completes after its replacement', async () => {
    const pending = Promise.withResolvers<readonly PairedSession[]>()
    let calls = 0
    const source = new PairingDirectory(api(() => ++calls === 1 ? pending.promise : Promise.resolve(rows)), true)
    const first = source.refresh()
    await source.refresh()
    pending.resolve([])
    await first
    expect(source.store.getSnapshot().sessions).toEqual(rows)
    source.dispose()
  })

  it('ignores response completion after disposal and does not start another request', async () => {
    const pending = Promise.withResolvers<readonly PairedSession[]>()
    let calls = 0
    const source = new PairingDirectory(api(() => { calls++; return pending.promise }), true)
    const first = source.refresh()
    const state = source.store.getSnapshot()
    source.dispose()
    pending.resolve(rows)
    await first
    await source.refresh()
    expect(calls).toBe(1)
    expect(source.store.getSnapshot()).toBe(state)
  })
})
