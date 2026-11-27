import type { Context } from '@deepseek-ai/cordis'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { CredentialKey, CredentialRecord } from '@deepseek-ai/dsh-credentials'

/** Credentials record key BrowserAuth uses for its signing secret. */
export const BROWSER_SECRET_RECORD_KEY = 'client-connection/browser-session'

/** Credentials record key the session registry persists its snapshot under. */
export const BROWSER_SESSIONS_RECORD_KEY = 'client-connection/browser-sessions'

/** Key-aware credential-record double for Connection authentication tests. */
export class RecordCredentials {
  readonly records = new Map<string, CredentialRecord | undefined>()
  discardWrites = false
  /** When set, every record write rejects with this value (durable-store failure). */
  writeError: unknown = undefined
  reads = 0
  modifies = 0

  /** The signing-secret record, the record most authentication tests inspect. */
  get record(): CredentialRecord | undefined {
    return this.records.get(BROWSER_SECRET_RECORD_KEY)
  }

  set record(value: CredentialRecord | undefined) {
    this.records.set(BROWSER_SECRET_RECORD_KEY, value)
  }

  private normalize(key: unknown): string {
    return typeof key === 'string' ? key : BROWSER_SECRET_RECORD_KEY
  }

  readRecord(key?: unknown): Promise<CredentialRecord | undefined> {
    this.reads += 1
    return Promise.resolve(this.records.get(this.normalize(key)))
  }

  async modifyRecord(
    key: unknown,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    this.modifies += 1
    if (this.writeError !== undefined) throw this.writeError
    const normalized = this.normalize(key)
    const next = await mutate(this.records.get(normalized))
    if (this.discardWrites) return undefined
    if (next !== undefined) this.records.set(normalized, next)
    return this.records.get(normalized)
  }

  deleteRecord(key: unknown = BROWSER_SECRET_RECORD_KEY): Promise<void> {
    this.records.delete(this.normalize(key))
    return Promise.resolve()
  }

  /** Settle every queued background snapshot write before asserting record counts. */
  async settle(): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }
}

/** Record-only provider; reference operations fail if an authentication test unexpectedly uses them. */
class RecordCredentialProvider extends CredentialProvider {
  constructor(ctx: Context, private readonly store: RecordCredentials) {
    super(ctx)
  }

  override resolve(): never { throw new Error('Authentication fixture does not resolve credential references') }
  override describe(): never { throw new Error('Authentication fixture does not describe credential references') }
  override set(): never { throw new Error('Authentication fixture does not set credential references') }
  override unset(): never { throw new Error('Authentication fixture does not unset credential references') }
  override describeRecord(): never { throw new Error('Authentication fixture does not describe records') }
  override listRecords(): never { throw new Error('Authentication fixture does not enumerate records') }

  override readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    return this.store.readRecord(key)
  }

  override modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    return this.store.modifyRecord(key, mutate)
  }

  override deleteRecord(key: CredentialKey): Promise<void> {
    return this.store.deleteRecord(key)
  }
}

/**
 * Mount the credential-record double through the full provider protocol.
 * @param ctx - context owning provider registration and disposal.
 * @param store - key-aware records and fault controls.
 * @returns the provider backed by the supplied records.
 */
export function createRecordCredentialProvider(ctx: Context, store: RecordCredentials): CredentialProvider {
  return new RecordCredentialProvider(ctx, store)
}

/** Provide the record operations Connection needs during authentication setup. */
export function provideBrowserCredentials(ctx: Context, store: RecordCredentials = new RecordCredentials()): RecordCredentials {
  createRecordCredentialProvider(ctx, store)
  return store
}
