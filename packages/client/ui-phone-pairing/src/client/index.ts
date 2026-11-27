/** Phone pairing settings and root-owned action notices. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { fetchPairingApi } from './api.ts'
import { PairingDirectory } from './directory.ts'
import { PhonePairingPanel, type PhonePairingInjected } from './PhonePairingPanel.tsx'
import { PairingToast, type PairingNotice, type PairingToastInjected } from './PairingToast.tsx'
import { en, zh } from './locales.ts'

/** Connection determines whether the current client can mint a pairing URL. */
export const inject = ['slots', 'locale', 'connection']

/**
 * Register pairing controls and own their request, query, and notice lifetimes.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind('phonePairing')
  ctx.effect(() => ctx.locale.register('phonePairing', { zh, en }), 'ui-phone-pairing: dictionaries')
  const controller = new AbortController()
  const api = fetchPairingApi((...args) => globalThis.fetch(...args), controller.signal)
  const phone = !(ctx.get('connection') as ConnectionHandle).isLoopback
  const directory = new PairingDirectory(api, phone)
  const notice = createSnapshotStore<PairingNotice | null>(null)
  let sequence = 0
  ctx.effect(() => {
    void directory.refresh()
    return () => { directory.dispose(); controller.abort(); notice.set(null) }
  }, 'ui-phone-pairing: requests')
  const injected = (): PhonePairingInjected => ({
    hooks: { directory: directory.store },
    mint: input => api.mint(input),
    revoke: async (id) => { await api.revoke(id); await directory.refresh() },
    refresh: () => directory.refresh(),
    notify: (text, success) => {
      if (!controller.signal.aborted) notice.set({ id: ++sequence, text, success })
    },
    phone,
    now: () => Date.now(),
  })
  ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'phone-pairing', order: 46,
    label: () => t('nav'), locale: 'phonePairing', inject: injected,
  }, PhonePairingPanel)), 'ui-phone-pairing: settings')
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'phone-pairing.notice',
    inject: (): PairingToastInjected => ({
      hooks: { notice },
      dismiss: (id) => { if (notice.getSnapshot()?.id === id) notice.set(null) },
    }),
  }, PairingToast)), 'ui-phone-pairing: notice')
}
