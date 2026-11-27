/** Pairing form, expiring QR, and registered devices backed by plugin-owned queries. */
import { useEffect, useState, type ReactNode } from 'react'
import { Button, Input, RiskConfirmation, IconLoadingOutlineRegular, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { MintedPairing, PairedSession, PairingApi } from './api.ts'
import { errorText, type PairingDirectoryState } from './directory.ts'
import { encodeQr, type QrMatrix } from './qr.ts'
import css from './PhonePairingPanel.module.css'

/** What the slot framework injects into the section. */
export interface PhonePairingInjected {
  readonly hooks: { readonly directory: HostObservable<PairingDirectoryState> }
  /** Mint a single-use link for the selected device and address. */
  readonly mint: PairingApi['mint']
  /** Revoke the device and refresh the directory. */
  readonly revoke: PairingApi['revoke']
  /** Refresh registered devices and available addresses. */
  readonly refresh: () => Promise<void>
  /** Publish a transient action result outside the settings panel. */
  readonly notify: (text: string, success: boolean) => void
  /** Whether this client is a phone (non-loopback host): minting is hidden there. */
  readonly phone: boolean
  /** Host clock; injectable so the expiry countdown is testable. */
  readonly now: () => number
}

/** Composed props: the injected face plus the locale seat. */
export type PhonePairingPanelProps = InjectFace<PhonePairingInjected> & PropsLocale<'phonePairing'>

/** Pairing time-to-live choices in minutes; Connection caps a token at ten minutes. */
const TTL_MINUTES = [5, 10] as const

/**
 * Render a QR matrix as inline SVG (one rect per dark module, four-module quiet zone).
 * @param props.text - the payload to encode.
 * @param props.label - the accessible name of the image.
 * @returns the SVG element, or nothing when the payload exceeds what the encoder holds
 * (the link text and the copy button next to it still carry the pairing URL).
 */
function QrCode({ text, label }: { text: string; label: string }): ReactNode {
  let matrix: QrMatrix
  try {
    matrix = encodeQr(text)
  } catch (error) {
    // Over-capacity URLs remain available through the text and copy action.
    void error
    return null
  }
  const quiet = 4
  const total = matrix.size + quiet * 2
  const rects: ReactNode[] = []
  matrix.modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) rects.push(<rect key={`${String(x)}-${String(y)}`} x={x + quiet} y={y + quiet} width={1} height={1} />)
    })
  })
  return (
    <svg className={css.qr} viewBox={`0 0 ${String(total)} ${String(total)}`} shapeRendering="crispEdges" role="img" aria-label={label}>
      <rect width={total} height={total} fill="#fff" />
      <g fill="#000">{rects}</g>
    </svg>
  )
}

/**
 * Format a host-clock timestamp for the session table.
 * @param ms - milliseconds since the epoch.
 * @returns a locale date-time string.
 */
function timestamp(ms: number): string {
  return new Date(ms).toLocaleString()
}

/**
 * Name one mintable origin in the route picker. The authority alone is what
 * distinguishes the routes and what the person recognises; the scheme is the
 * same for every entry a deployment offers in practice.
 * @param origin - the origin as Connection returned it.
 * @returns its authority, or the whole origin when it does not parse.
 */
function originLabel(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

/**
 * Render the section.
 * @param props - the injected face and the dictionary seat.
 * @returns the section element tree.
 */
export function PhonePairingPanel(props: PhonePairingPanelProps): ReactNode {
  const { t, phone, now, useDirectory, refresh, notify } = props
  const { sessions, origins, loading, sessionsError, originsError } = useDirectory(value => value)
  const [deviceLabel, setDeviceLabel] = useState('')
  const [ttlMinutes, setTtlMinutes] = useState<number>(10)
  const [origin, setOrigin] = useState<string | undefined>(undefined)
  const [minting, setMinting] = useState(false)
  const [minted, setMinted] = useState<MintedPairing | undefined>(undefined)
  const [tick, setTick] = useState(0)
  const [revoking, setRevoking] = useState<PairedSession | undefined>(undefined)
  const [acknowledged, setAcknowledged] = useState(false)
  const [revokeBusy, setRevokeBusy] = useState(false)

  // Countdown: re-render once a second while a minted link is on screen.
  useEffect(() => {
    if (minted === undefined) return undefined
    const timer = setInterval(() => { setTick(value => value + 1) }, 1000)
    return () => { clearInterval(timer) }
  }, [minted])

  const mint = async (): Promise<void> => {
    setMinting(true)
    try {
      // An origin travels only when the person had a choice to make: with one
      // route, or none read, the field stays out and the route takes the
      // deployment's own first choice — the same request an older client sends.
      const chosen = origins.length > 1 ? (origins.includes(origin ?? '') ? origin : origins[0]) : undefined
      const request = { deviceLabel: deviceLabel.trim(), ttlMs: ttlMinutes * 60_000 }
      setMinted(await props.mint(chosen === undefined ? request : { ...request, origin: chosen }))
    } catch (error) {
      setMinted(undefined)
      notify(t('mintFailed', { message: errorText(error) }), false)
    } finally {
      setMinting(false)
    }
  }

  const copy = async (url: string): Promise<void> => {
    const copied = await writeClipboard(url)
    notify(t(copied ? 'copied' : 'copyFailed'), copied)
  }

  const confirmRevoke = async (): Promise<void> => {
    // The dialog only opens over a selected session; RiskConfirmation calls
    // onConfirm only while open.
    /* v8 ignore next -- an open dialog always carries its session. */
    if (revoking === undefined) return
    setRevokeBusy(true)
    try {
      await props.revoke(revoking.sessionId)
      notify(t('revoked', { device: revoking.deviceLabel }), true)
      setRevoking(undefined)
      setAcknowledged(false)
    } catch (error) {
      notify(t('revokeFailed', { message: errorText(error) }), false)
    } finally {
      setRevokeBusy(false)
    }
  }

  const remainingSeconds = minted === undefined ? 0 : Math.max(0, Math.ceil((minted.expiresAt - now()) / 1000))
  void tick

  return (
    <section className={css.panel} aria-label={t('title')}>
      <h2 className={css.heading}>{t('title')}</h2>
      <p className={css.text}>{t('intro')}</p>
      {!phone && origins.length > 1 && <p className={css.text}>{t('originHint')}</p>}
      {phone
        ? <p className={css.text}>{t('phoneOnly')}</p>
        : (
          <form
            className={css.form}
            onSubmit={(event) => { event.preventDefault(); void mint() }}
          >
            <label className={css.field}>
              {t('deviceLabel')}
              <Input
                className={css.input ?? ''}
                value={deviceLabel}
                placeholder={t('deviceLabelPlaceholder')}
                onChange={(event) => { setDeviceLabel(event.currentTarget.value) }}
              />
            </label>
            {origins.length > 1 && (
              <label className={css.field}>
                {t('origin')}
                <select
                  className={css.select}
                  value={origins.includes(origin ?? '') ? origin : origins[0]}
                  onChange={(event) => { setOrigin(event.currentTarget.value) }}
                >
                  {origins.map(entry => (
                    <option key={entry} value={entry}>{originLabel(entry)}</option>
                  ))}
                </select>
              </label>
            )}
            <label className={css.field}>
              {t('ttl')}
              <select
                className={css.select}
                value={ttlMinutes}
                onChange={(event) => { setTtlMinutes(Number(event.currentTarget.value)) }}
              >
                {TTL_MINUTES.map(minutes => (
                  <option key={minutes} value={minutes}>{t('ttlMinutes', { minutes })}</option>
                ))}
              </select>
            </label>
            <Button variant="primary" type="submit" disabled={minting || deviceLabel.trim() === ''}>
              {minting ? t('minting') : t('mint')}
            </Button>
          </form>
        )}
      {originsError !== undefined && <p className={css.error} role="alert">{t('originsFailed', { message: originsError })}</p>}
      {minted !== undefined && (
        <div aria-label={t('resultTitle')} role="region">
          <h3 className={css.heading}>{t('resultTitle')}</h3>
          <p className={css.text}>{remainingSeconds > 0 ? t('resultHint') : t('expired')}</p>
          {remainingSeconds > 0 && (
            <div className={css.result}>
              <QrCode text={minted.authenticatedUrl} label={t('qrLabel')} />
              <div className={css.linkGroup}>
                <p className={css.link}>{minted.authenticatedUrl}</p>
                <p className={css.text}>{t('expiresIn', { seconds: remainingSeconds })}</p>
                <Button size="sm" onClick={() => { void copy(minted.authenticatedUrl) }}>{t('copy')}</Button>
              </div>
            </div>
          )}
        </div>
      )}
      <div>
        <div className={css.form}>
          <h3 className={css.heading}>{t('sessionsTitle')}</h3>
          <Button size="sm" disabled={loading} onClick={() => { void refresh() }}>{t('refresh')}</Button>
        </div>
        {sessionsError !== undefined && <p className={css.error} role="alert">{t('loadFailed', { message: sessionsError })}</p>}
        {sessions === undefined && loading && <div className={css.loading} role="status" aria-label={t('loading')}><IconLoadingOutlineRegular className={css.spinner} /></div>}
        {sessions !== undefined && sessions.length === 0 && <p className={css.text}>{t('noSessions')}</p>}
        {sessions !== undefined && sessions.length > 0 && (
          <ul className={css.sessions}>
            {sessions.map(session => (
              <li key={session.sessionId} className={css.session}>
                <div className={css.sessionDetails}>
                  <div className={css.device}>{session.deviceLabel}</div>
                  <p className={css.text}>{session.revokedAt === undefined ? t('stateActive') : t('stateRevoked')}</p>
                  <dl className={css.dates}>
                    <dt>{t('columnIssued')}</dt><dd>{timestamp(session.issuedAt)}</dd>
                    <dt>{t('columnExpires')}</dt><dd>{timestamp(session.expiresAt)}</dd>
                  </dl>
                </div>
                {session.revokedAt === undefined && (
                  <Button size="sm" variant="outline" aria-label={`${t('revoke')} ${session.deviceLabel}`}
                    onClick={() => { setAcknowledged(false); setRevoking(session) }}>
                    {t('revoke')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <RiskConfirmation
        open={revoking !== undefined}
        title={t('revokeTitle')}
        description={t('revokeDescription', { device: revoking?.deviceLabel ?? '' })}
        acknowledgeLabel={t('revokeAcknowledge')}
        cancelLabel={t('cancel')}
        closeLabel={t('close')}
        confirmLabel={revokeBusy ? t('revoking') : t('confirmRevoke')}
        acknowledged={acknowledged}
        disabled={revokeBusy}
        onAcknowledgedChange={setAcknowledged}
        onCancel={() => { setRevoking(undefined); setAcknowledged(false) }}
        onConfirm={() => { void confirmRevoke() }}
      />
    </section>
  )
}
