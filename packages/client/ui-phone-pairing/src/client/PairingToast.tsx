/** Root-owned pairing notices remain visible when Settings closes. */
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace } from '@deepseek-ai/dsh-client-ui-slots'

/** One transient pairing action result. */
export interface PairingNotice {
  readonly id: number
  readonly text: string
  readonly success: boolean
}

/** Notice source and dismissal supplied by the plugin owner. */
export interface PairingToastInjected {
  readonly hooks: { readonly notice: HostObservable<PairingNotice | null> }
  /** Dismiss only the notice whose animation completed. */
  readonly dismiss: (id: number) => void
}

/**
 * Present the latest pairing result through the shared app-wide toast.
 * @param props - notice hook and keyed dismissal.
 * @returns the current notice or nothing.
 */
export function PairingToast({ useNotice, dismiss }: InjectFace<PairingToastInjected>) {
  const notice = useNotice(value => value)
  return notice === null ? null : <Toast key={notice.id} text={notice.text}
    {...notice.success ? { tone: 'success' as const } : { holdMs: 6000 }}
    onDone={() => { dismiss(notice.id) }} />
}
