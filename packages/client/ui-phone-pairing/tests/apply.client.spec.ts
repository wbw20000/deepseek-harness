/** Plugin-owned queries, scoped registrations, and request teardown. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply, inject } from '../src/client/index.ts'
import { PhonePairingPanel, type PhonePairingInjected } from '../src/client/PhonePairingPanel.tsx'
import { PairingToast, type PairingToastInjected } from '../src/client/PairingToast.tsx'
import { en, zh } from '../src/client/locales.ts'

interface Recorded {
  name: string
  id?: string
  locale?: string
  inject?: unknown
  label?: unknown
  component: unknown
}

async function boot(loopback = true) {
  const ctx = new Context()
  const registered: Recorded[] = []
  const dictionaries = new Map<string, unknown>()
  const seen: { path: string; signal: AbortSignal | null | undefined }[] = []
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    seen.push({ path: input, signal: init?.signal })
    return Response.json(input.endsWith('.origins') ? { origins: ['https://desk.example'] } : { sessions: [] })
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  ctx.provide('slots', {
    inject: (_name: string, register: () => () => void) => register(),
    register: (options: Omit<Recorded, 'component'>, component: unknown) => {
      const entry = { ...options, component }
      registered.push(entry)
      return () => { registered.splice(registered.indexOf(entry), 1) }
    },
  } as never)
  ctx.provide('locale', {
    bind: () => (key: string) => key,
    register: (ns: string, dicts: unknown) => {
      dictionaries.set(ns, dicts)
      return () => { dictionaries.delete(ns) }
    },
  } as never)
  ctx.provide('connection', { isLoopback: loopback } as never)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  onTestFinished(async () => { await fiber.dispose() })
  await fiber.await()
  const section = registered.find(row => row.name === 'settings.section')!
  const overlay = registered.find(row => row.name === 'shell.overlay')!
  return {
    registered, dictionaries, seen,
    face: (section.inject as () => PhonePairingInjected)(),
    notice: (overlay.inject as () => PairingToastInjected)(),
    dispose: () => fiber.dispose(),
  }
}

describe('ui-phone-pairing apply', () => {
  it('depends on Connection locality', () => {
    expect(inject).toEqual(['slots', 'locale', 'connection'])
  })

  it('owns dictionaries, settings, notices, and request cancellation through disposal', async () => {
    const app = await boot()
    expect(app.dictionaries.get('phonePairing')).toEqual({ zh, en })
    expect(app.registered.map(row => [row.name, row.id, row.component])).toEqual([
      ['settings.section', 'phone-pairing', PhonePairingPanel],
      ['shell.overlay', 'phone-pairing.notice', PairingToast],
    ])
    expect(app.face.phone).toBe(false)
    expect(typeof app.face.now()).toBe('number')
    await app.face.refresh()
    expect(app.face.hooks.directory.getSnapshot().sessions).toEqual([])
    app.face.notify('copied', true)
    const first = app.notice.hooks.notice.getSnapshot()!
    app.face.notify('revoked', true)
    app.notice.dismiss(first.id)
    expect(app.notice.hooks.notice.getSnapshot()?.text).toBe('revoked')
    await app.dispose()
    expect(app.seen.every(call => call.signal?.aborted)).toBe(true)
    expect(app.registered).toEqual([])
    expect(app.dictionaries.size).toBe(0)
    expect(app.notice.hooks.notice.getSnapshot()).toBeNull()
    app.face.notify('late result', true)
    expect(app.notice.hooks.notice.getSnapshot()).toBeNull()
  })

  it('hides minting for a remote page and does not query host-only addresses', async () => {
    const app = await boot(false)
    await app.face.refresh()
    expect(app.face.phone).toBe(true)
    expect(app.seen.every(call => call.path === './api/connection.sessions')).toBe(true)
  })
})
