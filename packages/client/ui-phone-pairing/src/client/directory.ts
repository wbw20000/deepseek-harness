/** Plugin-owned paired-device queries; refreshing retains the last readable rows. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { PairedSession, PairingApi } from './api.ts'

/** Latest paired devices, available addresses, and independently retryable query failures. */
export interface PairingDirectoryState {
  sessions: readonly PairedSession[] | undefined
  origins: readonly string[]
  loading: boolean
  sessionsError: string | undefined
  originsError: string | undefined
}

/** Query lifetime belongs to the client plugin, including in-flight response admission. */
export class PairingDirectory {
  /** Query results and loading state published to the pairing panel. */
  readonly store = createSnapshotStore<PairingDirectoryState>({
    sessions: undefined, origins: [], loading: false, sessionsError: undefined, originsError: undefined,
  })
  private generation = 0
  private disposed = false

  /**
   * @param api - authenticated same-origin query port.
   * @param phone - whether minting addresses are unavailable on this client.
   */
  constructor(private readonly api: PairingApi, private readonly phone: boolean) {}

  /** Refresh both queries; stale or disposed responses cannot replace current state. */
  async refresh(): Promise<void> {
    if (this.disposed) return
    const generation = ++this.generation
    this.store.update((state) => { state.loading = true })
    const [sessions, origins] = await Promise.allSettled([
      this.api.sessions(), this.phone ? Promise.resolve([]) : this.api.origins(),
    ])
    if (generation !== this.generation) return
    this.store.update((state) => {
      state.loading = false
      state.sessionsError = sessions.status === 'rejected' ? errorText(sessions.reason) : undefined
      state.originsError = origins.status === 'rejected' ? errorText(origins.reason) : undefined
      if (sessions.status === 'fulfilled') state.sessions = sessions.value
      if (origins.status === 'fulfilled') state.origins = origins.value
    })
  }

  /** Ignore outstanding responses after plugin teardown. */
  dispose(): void { this.disposed = true; this.generation++ }
}

/**
 * Display a rejected request's diagnostic without assuming its error representation.
 * @param error - request rejection.
 * @returns readable failure text.
 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
