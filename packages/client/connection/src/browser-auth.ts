/** Browser-session authentication for the Host Connection carrier. */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { PeerId } from '@deepseek-ai/dsh-typert-protocol'
import { CONNECT_PATH, type ConnectionInteractions } from './connect-protocol.ts'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { PairingTokens } from './pairing.ts'
import {
  trustedClientCertificateSerial,
  type MtlsClientCertificatePolicy,
} from './client-certificate.ts'
import { SessionRegistry, credentialSessionRegistryStore, type RegisteredSession } from './session-registry.ts'
import { decodeBase64Url, encodeBase64Url, tokenMatches } from './token-encoding.ts'
import { isLoopbackHostname } from './loopback-hostname.ts'
import type {
  ConnectionIndexRequest,
  ConnectionIndexResponse,
  ConnectionTrustRequest,
} from './rpc.ts'

const AUTH_RECORD_KEY = credentialKey('client-connection', 'browser-session')
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000
/** A cookie is renewed only after one full day since issuance, so each device rewrites its credential file at most once per day. */
const SESSION_RENEW_AFTER_MILLISECONDS = DAY_MILLISECONDS
const SECRET_BYTES = 32
const TOKEN_QUERY = 'token'
const COOKIE_PREFIX = 'dsh-auth-'
const COOKIE_PAYLOAD_VERSION = 2
const STORED_SECRET_VERSION = 1
/** deviceLabel recorded for sessions minted through the process launch token. */
const LAUNCH_DEVICE_LABEL = 'launch-token'
const PROCESS_LAUNCH_TOKENS = new WeakMap<object, string>()

/** SameSite attribute of every browser-session cookie this process issues and clears. */
export type CookieSameSite = 'strict' | 'lax'

/**
 * Static bilingual page served to unauthenticated requests on a non-loopback
 * host, explaining how to pair the device. No script, no external reference,
 * and no session material.
 */
export const UNPAIRED_DEVICE_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DeepSeek Harness：这台设备还没配对</title>
<style>body{font:16px/1.6 -apple-system,system-ui,sans-serif;margin:0 auto;max-width:34rem;padding:1.5rem;color:#1d1d1f;background:#fff}@media (prefers-color-scheme:dark){body{color:#f5f5f7;background:#1c1c1e}}h1{font-size:1.25rem}ol{padding-left:1.25rem}.en{margin-top:2rem;color:#6e6e73;font-size:.9rem}</style>
</head>
<body>
<h1>这台设备还没配对，或者配对已经过期</h1>
<ol>
<li>在电脑上打开 DeepSeek Harness，进入「设置 → 手机配对」，生成二维码。</li>
<li>用这台手机的相机扫码，在 Safari 里打开。</li>
<li>打开以后点「分享 → 添加到主屏幕」，以后从主屏幕图标进入，不用再扫码。</li>
</ol>
<p>二维码几分钟内有效，只能用一次。如果刚扫过码还看到这一页，请在电脑上重新生成。</p>
<p class="en" lang="en">This device is not paired, or its pairing has expired. On the computer, open DeepSeek Harness → Settings → Phone pairing, create a QR code, and scan it with this phone. A QR code works once and expires after a few minutes.</p>
</body>
</html>
`

interface StoredSecretPayload {
  readonly version: typeof STORED_SECRET_VERSION
  readonly secret: string
}

interface BrowserCookiePayload {
  readonly version: typeof COOKIE_PAYLOAD_VERSION
  readonly authority: string
  /** Registered session this cookie names; the registry decides revocation. */
  readonly sessionId: string
  readonly issuedAt: number
  readonly expiresAt: number
}

interface ApiCookiePayload extends Omit<BrowserCookiePayload, 'sessionId'> {
  readonly id: PeerId
}

type CookiePayload = BrowserCookiePayload | ApiCookiePayload

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function processLaunchToken(owner: object): string {
  const existing = PROCESS_LAUNCH_TOKENS.get(owner)
  if (existing !== undefined) return existing
  const created = encodeBase64Url(randomBytes(SECRET_BYTES))
  PROCESS_LAUNCH_TOKENS.set(owner, created)
  return created
}

function header(
  headers: ConnectionTrustRequest['headers'],
  name: string,
): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

/** Protocol-scoped cookie audience; HTTP retains its existing authority-only spelling. */
function requestAudience(headers: ConnectionTrustRequest['headers'], secure = false): string | undefined {
  const host = header(headers, 'host')
  if (host === undefined) return undefined
  try {
    const url = new URL(`${secure ? 'https:' : 'http:'}//${host}`)
    return secure ? url.origin : url.host
  } catch {
    return undefined
  }
}

function canonicalSecret(value: unknown): Buffer | undefined {
  if (typeof value !== 'string') return undefined
  const decoded = decodeBase64Url(value)
  if (decoded === undefined || decoded.byteLength !== SECRET_BYTES) return undefined
  return decoded
}

function storedSecret(record: CredentialRecord | undefined): Buffer | undefined {
  if (record === undefined) return undefined
  if (record.kind !== 'grant' || !isRecord(record.payload)
    || record.payload.version !== STORED_SECRET_VERSION) {
    throw new Error('client-connection: browser-session credential record has an unsupported format')
  }
  const secret = canonicalSecret(record.payload.secret)
  if (secret === undefined) {
    throw new Error('client-connection: browser-session credential record has an invalid secret')
  }
  return secret
}

function cookieName(authority: string): string {
  return COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest())
}

/** Read the exact generated cookie without implementing general Cookie decoding. */
function cookieValue(headerValue: string, name: string): string | undefined {
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=')
    if (at === -1 || segment.slice(0, at).trim() !== name) continue
    return segment.slice(at + 1).trim()
  }
  return undefined
}

/** Serialize the fixed browser-session attributes; generated names and values are cookie-safe base64url. */
function sessionCookie(
  name: string,
  value: string,
  expiresAt: number,
  maxAgeSeconds: number,
  secure: boolean,
  sameSite: CookieSameSite,
): string {
  return `${name}=${value}; Max-Age=${String(maxAgeSeconds)}; Path=/; Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=${sameSite === 'lax' ? 'Lax' : 'Strict'}${secure ? '; Secure' : ''}`
}

/** Expire one browser-session cookie; the value is irrelevant to the browser. */
function clearSessionCookie(name: string, secure: boolean, sameSite: CookieSameSite): string {
  return `${name}=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=${sameSite === 'lax' ? 'Lax' : 'Strict'}${secure ? '; Secure' : ''}`
}

function signature(secret: Buffer, body: string): Buffer {
  return createHmac('sha256', secret).update(body).digest()
}

function encodeCookie(payload: CookiePayload, secret: Buffer): string {
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))
  return `${'id' in payload ? 'v2' : 'v1'}.${body}.${encodeBase64Url(signature(secret, body))}`
}

function decodeCookie(value: string, secret: Buffer): CookiePayload | undefined {
  const parts = value.split('.')
  const [version, body, encodedSignature] = parts
  if (parts.length !== 3 || (version !== 'v1' && version !== 'v2') || body === undefined || encodedSignature === undefined) {
    return undefined
  }
  const actualSignature = decodeBase64Url(encodedSignature)
  if (actualSignature === undefined) return undefined
  const expectedSignature = signature(secret, body)
  if (actualSignature.byteLength !== expectedSignature.byteLength
    || !timingSafeEqual(actualSignature, expectedSignature)) return undefined
  let decoded: unknown
  try {
    const bodyBytes = decodeBase64Url(body)
    if (bodyBytes === undefined) return undefined
    decoded = JSON.parse(bodyBytes.toString('utf8'))
  } catch {
    return undefined
  }
  if (!isRecord(decoded)
    || decoded.version !== COOKIE_PAYLOAD_VERSION
    || typeof decoded.authority !== 'string'
    || typeof decoded.issuedAt !== 'number' || !Number.isSafeInteger(decoded.issuedAt)
    || typeof decoded.expiresAt !== 'number' || !Number.isSafeInteger(decoded.expiresAt)) return undefined
  const payload = {
    version: COOKIE_PAYLOAD_VERSION, authority: decoded.authority, issuedAt: decoded.issuedAt, expiresAt: decoded.expiresAt,
  } as const
  if (version === 'v2') {
    if (typeof decoded.id !== 'string' || decoded.id.length === 0) return undefined
    return { ...payload, id: decoded.id as PeerId }
  }
  if (typeof decoded.sessionId !== 'string' || decoded.sessionId.length === 0) return undefined
  return { ...payload, sessionId: decoded.sessionId }
}

async function initializeSecret(credentials: CredentialProvider): Promise<Buffer> {
  const generated: StoredSecretPayload = {
    version: STORED_SECRET_VERSION,
    secret: encodeBase64Url(randomBytes(SECRET_BYTES)),
  }
  const record = await credentials.modifyRecord(AUTH_RECORD_KEY, (current) => {
    if (current !== undefined) {
      storedSecret(current)
      return Promise.resolve(undefined)
    }
    return Promise.resolve({ kind: 'grant', payload: generated })
  })
  const secret = storedSecret(record)
  if (secret === undefined) {
    throw new Error('client-connection: browser-session credential record was not created')
  }
  return secret
}

/** Verified identity of the browser session one request's cookie names. */
export interface AuthenticatedSession {
  /** Id of the registered, unrevoked, unexpired session. */
  readonly sessionId: string
  /** Lowercase hexadecimal serial of the certificate bound to the session, or undefined when unbound. */
  readonly certificateSerial: string | undefined
}

/** Full verified cookie context retained for the index-request renewal attempt. */
interface VerifiedSession {
  /** Canonical request authority the cookie was signed for. */
  readonly authority: string
  /** Decoded signed payload of the presented cookie. */
  readonly payload: BrowserCookiePayload
  /** Registered, unrevoked, unexpired session the payload names. */
  readonly session: RegisteredSession
}

/** Outcome of revoking the session presented by one request's cookie. */
export interface SessionLogout {
  /** Session id carried by the decoded cookie payload, or undefined when no cookie signed for the request authority was present. */
  readonly sessionId: string | undefined
  /** Whether this call actually revoked a still-valid session; a repeated logout leaves this false. */
  readonly revoked: boolean
  /** Cookie-clearing `Set-Cookie` value, or undefined when no cookie signed for the request authority was present. */
  readonly clearCookie: string | undefined
}

/**
 * Process launch-token and one-shot pairing-token exchange, persistent
 * signed-cookie verification, and server-side session revocation. Connection
 * loads the credential provider's signing secret and the registered-session
 * table during activation and retains both for synchronous request
 * authentication.
 */
export class BrowserAuth {
  private readonly launchToken: string
  private readonly maxAgeMilliseconds: number
  private readonly pairing = new PairingTokens()

  private constructor(
    processOwner: object,
    private readonly secret: Buffer,
    maxAgeDays: number,
    private readonly cookieSecure: boolean,
    private readonly registry: SessionRegistry,
    private readonly cookieSameSite: CookieSameSite = 'strict',
    private readonly mtlsPolicy: MtlsClientCertificatePolicy = {
      serialHeader: undefined,
      trustedProxies: [],
    },
  ) {
    this.launchToken = processLaunchToken(processOwner)
    this.maxAgeMilliseconds = maxAgeDays * DAY_MILLISECONDS
    if (!Number.isSafeInteger(this.maxAgeMilliseconds)
      || !Number.isSafeInteger(Date.now() + this.maxAgeMilliseconds)) {
      throw new Error('client-connection: cookieMaxAgeDays exceeds the safe timestamp range')
    }
  }

  /**
   * Initialize browser authentication, create its durable signing secret when
   * this Harness home has none, and load the registered-session table.
   * @param processOwner - root application context retaining one token across Connection reloads.
   * @param credentials - persistent credential provider for the Web profile.
   * @param maxAgeDays - positive absolute browser-cookie lifetime in days.
   * @param cookieSecure - add the `Secure` cookie attribute; enable only behind an HTTPS-terminating reverse proxy.
   * @param mtlsPolicy - client-certificate serial-header policy; the default never trusts a serial header.
   * @param cookieSameSite - SameSite attribute of issued and cleared cookies; `'strict'` never sends
   *   the cookie on cross-site navigations, while `'lax'` also sends it on top-level GET navigations
   *   initiated off-site. The `/api` and WebSocket Host, Sec-Fetch-Site, and Origin checks apply
   *   unchanged under both values.
   * @returns initialized authentication owner with the process owner's launch token.
   */
  static async create(
    processOwner: object,
    credentials: CredentialProvider,
    maxAgeDays: number,
    cookieSecure = false,
    mtlsPolicy: MtlsClientCertificatePolicy = { serialHeader: undefined, trustedProxies: [] },
    cookieSameSite: CookieSameSite = 'strict',
  ): Promise<BrowserAuth> {
    const registry = new SessionRegistry(credentialSessionRegistryStore(credentials))
    await registry.loaded
    return new BrowserAuth(
      processOwner,
      await initializeSecret(credentials),
      maxAgeDays,
      cookieSecure,
      registry,
      cookieSameSite,
      mtlsPolicy,
    )
  }

  /**
   * Add this process's launch token to the ordinary application root URL.
   * @param baseUrl - canonical browser origin without credentials.
   * @returns root URL carrying the process token as its sole authentication input.
   */
  authenticatedUrl(baseUrl: string): string {
    return this.withToken(baseUrl, this.launchToken)
  }

  /**
   * Mint one single-use pairing token and add it to an application root URL.
   * @param baseUrl - canonical browser origin without credentials.
   * @param ttlMs - pairing-token time to live between 1 ms and ten minutes.
   * @param deviceLabel - label recorded for the session issued at consumption.
   * @returns the one-shot login URL and the token's absolute expiry.
   */
  pairingUrl(
    baseUrl: string,
    ttlMs: number,
    deviceLabel: string,
  ): { readonly authenticatedUrl: string; readonly expiresAt: number } {
    const minted = this.pairing.mint(ttlMs, deviceLabel)
    return { authenticatedUrl: this.withToken(baseUrl, minted.token), expiresAt: minted.expiresAt }
  }

  private withToken(baseUrl: string, token: string): string {
    const url = new URL(baseUrl)
    url.searchParams.set(TOKEN_QUERY, token)
    return url.href
  }

  /** Launch token or pending pairing token behind one `?token=` value, or undefined. */
  private exchangeToken(candidate: string): string | undefined {
    if (tokenMatches(candidate, this.launchToken)) return LAUNCH_DEVICE_LABEL
    return this.pairing.consume(candidate)?.deviceLabel
  }

  /**
   * Authenticate an index request. A valid root query token (the process
   * launch token or a one-shot pairing token) registers a session, mints the
   * cookie, and redirects to clean `./`; a valid cookie lets the caller serve
   * the index; every other request receives the same minimal 401 response.
   * @param req - incoming root or configured-index request.
   * @param res - response owned when this method returns false.
   * @param secure - whether the receiving listener serves TLS.
   * @returns true only when the caller may serve index.html.
   */
  authorizeIndex(req: ConnectionIndexRequest, res: ConnectionIndexResponse, secure = false): boolean {
    /* v8 ignore next -- node:http always supplies url on server requests. */
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    if (tokens.length > 0) {
      const singleToken = tokens.length === 1 ? tokens[0] : undefined
      if (req.method === 'GET' && url.pathname === '/' && singleToken !== undefined) {
        const deviceLabel = this.exchangeToken(singleToken)
        const authority = requestAudience(req.headers, secure)
        if (deviceLabel !== undefined && authority !== undefined) {
          // Both token kinds (process launch and pairing) bind the trusted
          // client-certificate serial of the exchanging request, so the
          // registered session only authenticates from that device.
          this.writeSessionCookie(
            res,
            authority,
            deviceLabel,
            trustedClientCertificateSerial(req, this.mtlsPolicy),
            secure,
          )
          return false
        }
      }
      if (req.method === 'GET' && url.pathname === '/' && this.isAuthenticated(req, secure)) {
        res.writeHead(303, {
          'cache-control': 'no-store',
          'location': './',
          'referrer-policy': 'no-referrer',
        })
        res.end()
        return false
      }
      this.writeUnauthorized(req, res)
      return false
    }
    const verified = this.verifiedSession(req, secure)
    if (verified !== undefined) {
      this.renewCookie(verified, req, res, secure)
      return true
    }
    this.writeUnauthorized(req, res)
    return false
  }

  /** Register the exchanged session and set its cookie; the exchange cannot await the durable write. */
  private writeSessionCookie(
    res: ConnectionIndexResponse,
    authority: string,
    deviceLabel: string,
    certificateSerial: string | undefined,
    secure: boolean,
  ): void {
    try {
      const session = this.registry.issueSync(
        deviceLabel,
        Date.now() + this.maxAgeMilliseconds,
        certificateSerial,
      )
      const value = encodeCookie({
        version: COOKIE_PAYLOAD_VERSION,
        authority,
        sessionId: session.sessionId,
        issuedAt: session.issuedAt,
        expiresAt: session.expiresAt,
      }, this.secret)
      res.writeHead(303, {
        'cache-control': 'no-store',
        'location': './',
        'referrer-policy': 'no-referrer',
        'set-cookie': sessionCookie(
          cookieName(authority), value, session.expiresAt,
          Math.floor(this.maxAgeMilliseconds / 1000), this.cookieSecure || secure, this.cookieSameSite,
        ),
      })
      res.end()
    } catch (error) {
      // Fail loud: the session table refused the registration, so no cookie
      // may be issued; the response carries no token material.
      res.writeHead(500, {
        'cache-control': 'no-store',
        'content-type': 'text/plain; charset=utf-8',
      })
      res.end(`dsh web session registration failed; ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }

  /**
   * Best-effort renewal for one authenticated index request: a cookie issued
   * at least a day ago extends its registered session to `now + maxAge` and
   * attaches a fresh cookie to the response the caller still owns. Any
   * failure only skips the renewal — the index is still served, just without
   * a fresh cookie this time.
   * @param verified - the verified cookie identity of the request.
   * @param req - the index request whose fetch metadata gates the renewal.
   * @param res - response the renewed cookie is attached to.
   */
  private renewCookie(
    verified: VerifiedSession,
    req: ConnectionIndexRequest,
    res: ConnectionIndexResponse,
    secure: boolean,
  ): void {
    try {
      this.extendCookie(verified, req, res, secure)
    } catch {
      /* renewal is best-effort; the index is served without a fresh cookie */
    }
  }

  /** Attempt one renewal; every refusal and failure surfaces as a skipped step. */
  private extendCookie(
    verified: VerifiedSession,
    req: ConnectionIndexRequest,
    res: ConnectionIndexResponse,
    secure: boolean,
  ): void {
    if (res.setHeader === undefined) return
    // A cross-site or same-site page can navigate the browser here with the
    // cookie attached, but only an open the user makes themselves — bookmark,
    // home-screen icon, address bar, or a same-origin page — extends the session.
    const fetchSite = header(req.headers, 'sec-fetch-site')?.toLowerCase()
    if (fetchSite !== undefined && fetchSite !== 'none' && fetchSite !== 'same-origin') return
    const now = Date.now()
    if (now - verified.payload.issuedAt < SESSION_RENEW_AFTER_MILLISECONDS) return
    const renewed = this.registry.renewSync(verified.session.sessionId, now + this.maxAgeMilliseconds)
    if (renewed === undefined) return
    const value = encodeCookie({
      version: COOKIE_PAYLOAD_VERSION,
      authority: verified.authority,
      sessionId: renewed.sessionId,
      issuedAt: now,
      expiresAt: renewed.expiresAt,
    }, this.secret)
    res.setHeader('set-cookie', sessionCookie(
      cookieName(verified.authority), value, renewed.expiresAt,
      Math.floor(this.maxAgeMilliseconds / 1000), this.cookieSecure || secure, this.cookieSameSite,
    ))
  }

  /**
   * Verify the authority-bound browser cookie on a Host request against the
   * signing secret, the cookie interval, and the session registry: an unknown
   * or revoked session never authenticates.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener serves TLS.
   * @returns true only for an unexpired cookie naming an unrevoked registered session.
   */
  isAuthenticated(request: ConnectionTrustRequest, secure = false): boolean {
    return this.authenticatedSession(request, secure) !== undefined
  }

  /**
   * Verify the presented cookie and return the registered session it names.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener serves TLS.
   * @returns the verified session identity, or undefined when the cookie is
   * missing, unsigned for this authority, expired, revoked, or naming a
   * certificate-bound session whose trusted-proxy serial does not match.
   */
  authenticatedSession(request: ConnectionTrustRequest, secure = false): AuthenticatedSession | undefined {
    const verified = this.verifiedSession(request, secure)
    return verified === undefined
      ? undefined
      : { sessionId: verified.session.sessionId, certificateSerial: verified.session.certificateSerial }
  }

  /**
   * Verify the presented cookie completely, retaining the decoded payload and
   * registered session for the index renewal.
   * @param request - request headers carrying Host and Cookie.
   * @returns the verified cookie context, or undefined when the cookie is
   * missing, unsigned for this authority, expired, revoked, or naming a
   * certificate-bound session whose trusted-proxy serial does not match.
   */
  private verifiedSession(request: ConnectionTrustRequest, secure = false): VerifiedSession | undefined {
    const authority = requestAudience(request.headers, secure)
    const rawCookie = header(request.headers, 'cookie')
    if (authority === undefined || rawCookie === undefined) return undefined
    const value = cookieValue(rawCookie, cookieName(authority))
    if (value === undefined) return undefined
    const payload = decodeCookie(value, this.secret)
    if (payload === undefined || !('sessionId' in payload) || payload.authority !== authority) return undefined
    const session = this.registry.lookup(payload.sessionId)
    if (session === undefined || session.revokedAt !== undefined) return undefined
    // A certificate-bound session authenticates only from a request whose
    // trusted proxy forwards the same certificate serial, so a copied cookie
    // pair is inert on any other device. Unbound sessions keep the previous
    // cookie-only behavior.
    if (session.certificateSerial !== undefined
      && trustedClientCertificateSerial(request, this.mtlsPolicy) !== session.certificateSerial) {
      return undefined
    }
    const now = Date.now()
    const valid = session.expiresAt > now
      && payload.issuedAt <= now
      && payload.expiresAt > now
      && payload.expiresAt > payload.issuedAt
      && payload.expiresAt - payload.issuedAt <= this.maxAgeMilliseconds
    if (!valid) return undefined
    return { authority, payload, session }
  }

  /**
   * Revoke the session presented by this request's cookie.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener serves TLS.
   * @returns the revoked session id, whether this call actually revoked it,
   * and the cookie-clearing `Set-Cookie` value; `clearCookie` is undefined
   * when the request carries no cookie signed for this authority.
   */
  async logout(request: ConnectionTrustRequest, secure = false): Promise<SessionLogout> {
    const authority = requestAudience(request.headers, secure)
    const rawCookie = header(request.headers, 'cookie')
    if (authority === undefined || rawCookie === undefined) {
      return { sessionId: undefined, revoked: false, clearCookie: undefined }
    }
    const value = cookieValue(rawCookie, cookieName(authority))
    if (value === undefined) {
      return { sessionId: undefined, revoked: false, clearCookie: undefined }
    }
    const payload = decodeCookie(value, this.secret)
    if (payload === undefined || !('sessionId' in payload) || payload.authority !== authority) {
      return { sessionId: undefined, revoked: false, clearCookie: undefined }
    }
    const revoked = await this.registry.revoke(payload.sessionId)
    return {
      sessionId: payload.sessionId,
      revoked,
      clearCookie: clearSessionCookie(cookieName(authority), this.cookieSecure || secure, this.cookieSameSite),
    }
  }

  /**
   * List registered browser sessions.
   * @returns the registrations; no cookie value is part of a registration.
   */
  listSessions(): Promise<readonly RegisteredSession[]> {
    return this.registry.list()
  }

  /**
   * Revoke one registered browser session.
   * @param sessionId - registration to revoke.
   * @returns false when it was unknown or already revoked, otherwise true.
   */
  revokeSession(sessionId: string): Promise<boolean> {
    return this.registry.revoke(sessionId)
  }

  /**
   * Revoke every session bound to one client-certificate serial: the device
   * certificate becomes unusable, and all of its cookies stop authenticating.
   * @param serial - lowercase hexadecimal certificate serial.
   * @returns the ids of the previously valid sessions this call revoked.
   * @throws when the serial is not a well-formed certificate serial.
   */
  async revokeCertificate(serial: string): Promise<readonly string[]> {
    return this.registry.revokeBySerial(serial)
  }

  /**
   * Exchange the launch token for an independent API operator; omitted interactions default to none.
   * @param req - trusted GET request on /connect with at most one interactions declaration.
   * @param res - response owned to completion, redirecting to the API mux on success.
   * @param secure - whether the receiving listener serves TLS.
   * @param publish - synchronously create the operator before exposing its signed credential.
   */
  authorizeConnect(
    req: ConnectionIndexRequest,
    res: ConnectionIndexResponse,
    secure: boolean,
    publish: (interactions: ConnectionInteractions) => PeerId,
  ): void {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const declarations = url.searchParams.getAll('interactions')
    const interactions = declarations[0] ?? 'none'
    if (declarations.length > 1 || (interactions !== 'answer' && interactions !== 'none')) {
      res.writeHead(400, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
      res.end('interactions must be declared once as answer or none\n')
      return
    }
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    const authority = requestAudience(req.headers, secure)
    if (req.method !== 'GET' || url.pathname !== CONNECT_PATH || tokens.length !== 1
      || authority === undefined || !tokenMatches(tokens.join(''), this.launchToken)) {
      this.writeUnauthorized(req, res)
      return
    }
    const issuedAt = Date.now()
    const expiresAt = issuedAt + this.maxAgeMilliseconds
    const id = publish(interactions)
    const value = encodeCookie({ version: 2, authority, id, issuedAt, expiresAt }, this.secret)
    res.writeHead(302, {
      'cache-control': 'no-store',
      'location': './api/remote.mux',
      'referrer-policy': 'no-referrer',
      'set-cookie': sessionCookie(
        cookieName(authority), value, expiresAt, Math.floor(this.maxAgeMilliseconds / 1000),
        secure || this.cookieSecure, this.cookieSameSite,
      ),
    })
    res.end()
  }

  /**
   * Verify an API credential without creating or reviving its operator.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener uses TLS.
   * @returns the signed operator id, or undefined for invalid, expired, or browser cookies.
   */
  authenticateApi(request: ConnectionTrustRequest, secure = false): PeerId | undefined {
    const payload = this.authenticate(request, secure)
    return payload !== undefined && 'id' in payload ? payload.id : undefined
  }

  private authenticate(request: ConnectionTrustRequest, secure: boolean): CookiePayload | undefined {
    const authority = requestAudience(request.headers, secure)
    const rawCookie = header(request.headers, 'cookie')
    if (authority === undefined || rawCookie === undefined) return undefined
    const value = cookieValue(rawCookie, cookieName(authority))
    if (value === undefined) return undefined
    const payload = decodeCookie(value, this.secret)
    if (payload === undefined || payload.authority !== authority) return undefined
    const now = Date.now()
    if (payload.issuedAt > now || payload.expiresAt <= now || payload.expiresAt <= payload.issuedAt
      || payload.expiresAt - payload.issuedAt > this.maxAgeMilliseconds) return undefined
    return payload
  }

  private writeUnauthorized(req: ConnectionIndexRequest, res: ConnectionIndexResponse): void {
    // The Host header decides, not the socket: phone traffic through frp/Caddy
    // arrives on a loopback socket while naming an FQDN.
    const authority = requestAudience(req.headers)
    const hostname = authority === undefined ? undefined : new URL(`http://${authority}`).hostname
    if (hostname !== undefined && !isLoopbackHostname(hostname)) {
      res.writeHead(401, {
        'cache-control': 'no-store',
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      })
      res.end(req.method === 'HEAD' ? undefined : UNPAIRED_DEVICE_PAGE)
      return
    }
    res.writeHead(401, {
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
    })
    res.end(req.method === 'HEAD'
      ? undefined
      : 'dsh web authentication required; reopen the URL printed by dsh web.\n')
  }
}
