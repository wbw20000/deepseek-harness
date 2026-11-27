/**
 * The fetch port over Connection's session routes: request shapes, JSON
 * decoding, and the error carried from a non-2xx reply.
 */
import { describe, expect, it } from 'vitest'
import { fetchPairingApi, MINT_PATH, ORIGINS_PATH, REVOKE_PATH, SESSIONS_PATH } from '../src/client/api.ts'

/** One recorded fetch call: the path, the init, and the body when it was a string. */
interface Call {
  input: string
  init?: RequestInit
  body?: string
}

/** A fetch recorder answering from a queue of responses. */
function recorder(responses: Response[]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const impl: typeof fetch = async (input, init) => {
    const call: Call = { input: typeof input === 'string' ? input : 'non-string input' }
    if (init !== undefined) call.init = init
    if (typeof init?.body === 'string') call.body = init.body
    calls.push(call)
    const next = responses.shift()
    if (next === undefined) throw new Error('recorder: no response queued')
    return next
  }
  return { fetch: impl, calls }
}

describe('fetchPairingApi', () => {
  it('mints with the label and ttl as JSON and returns the minted link', async () => {
    const { fetch, calls } = recorder([Response.json({ authenticatedUrl: 'https://dsh.example/?token=t', expiresAt: 42 })])
    const api = fetchPairingApi(fetch)
    await expect(api.mint({ deviceLabel: 'phone', ttlMs: 600_000 })).resolves.toEqual({ authenticatedUrl: 'https://dsh.example/?token=t', expiresAt: 42 })
    expect(calls[0]?.input).toBe(MINT_PATH)
    expect(calls[0]?.init).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' } })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ ttlMs: 600_000, deviceLabel: 'phone' })
  })

  it('names a chosen origin in the mint body and leaves the field out otherwise', async () => {
    const minted = { authenticatedUrl: 'https://desk.tailnet.ts.net/?token=t', expiresAt: 42 }
    const { fetch, calls } = recorder([Response.json(minted), Response.json({ origins: ['https://a.example', 'https://b.example'] })])
    const api = fetchPairingApi(fetch)
    await expect(api.mint({ deviceLabel: 'phone', ttlMs: 1, origin: 'https://desk.tailnet.ts.net' })).resolves.toEqual(minted)
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({ ttlMs: 1, deviceLabel: 'phone', origin: 'https://desk.tailnet.ts.net' })
    await expect(api.origins()).resolves.toEqual(['https://a.example', 'https://b.example'])
    expect(calls[1]).toEqual({ input: ORIGINS_PATH, init: { credentials: 'same-origin' } })
  })

  it('lists sessions and revokes one', async () => {
    const sessions = [{ sessionId: 's1', deviceLabel: 'phone', issuedAt: 1, expiresAt: 2 }]
    const { fetch, calls } = recorder([Response.json({ sessions }), Response.json({ revoked: true })])
    const api = fetchPairingApi(fetch)
    await expect(api.sessions()).resolves.toEqual(sessions)
    expect(calls[0]).toEqual({ input: SESSIONS_PATH, init: { credentials: 'same-origin' } })
    await expect(api.revoke('s1')).resolves.toBeUndefined()
    expect(calls[1]?.input).toBe(REVOKE_PATH)
    expect(JSON.parse(calls[1]?.body ?? '')).toEqual({ sessionId: 's1' })
  })

  it('rejects malformed wire replies before they enter view state', async () => {
    const { fetch } = recorder([
      Response.json({ sessions: [{ sessionId: 'missing-fields' }] }),
      Response.json({ origins: ['not-an-address'] }),
      Response.json({ authenticatedUrl: 'not-an-address', expiresAt: 'tomorrow' }),
    ])
    const api = fetchPairingApi(fetch)
    await expect(api.sessions()).rejects.toThrow()
    await expect(api.origins()).rejects.toThrow()
    await expect(api.mint({ deviceLabel: 'phone', ttlMs: 1 })).rejects.toThrow()
  })

  it('forwards the plugin abort signal to reads and mutations', async () => {
    const controller = new AbortController()
    const { fetch, calls } = recorder([Response.json({ sessions: [] }), Response.json({ revoked: true })])
    const api = fetchPairingApi(fetch, controller.signal)
    await api.sessions()
    await api.revoke('phone')
    controller.abort()
    expect(calls.every(call => call.init?.signal?.aborted === true)).toBe(true)
  })

  it('turns a non-2xx reply into an error carrying the server text, or the status when empty', async () => {
    const { fetch } = recorder([
      new Response('connection: pairing links are minted from the stable host only', { status: 403 }),
      new Response('', { status: 500 }),
    ])
    const api = fetchPairingApi(fetch)
    await expect(api.mint({ deviceLabel: 'x', ttlMs: 1 })).rejects.toThrow('stable host only')
    await expect(api.sessions()).rejects.toThrow('HTTP 500')
  })
})
