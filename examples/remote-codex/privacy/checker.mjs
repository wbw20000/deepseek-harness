/** Local-only, fail-closed checks for task text and every project MCP response. */
import { readFile, lstat, appendFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { lintSource } from '@secretlint/core'
import { rules as recommendedRules } from '@secretlint/secretlint-rule-preset-recommend'
import ipaddr from 'ipaddr.js'
import { containsFingerprint } from './fingerprints.mjs'

const LABELS = {
  'network-address': 'IP 或网络地址',
  'dns-configuration': 'DNS 配置',
  credential: '密钥或凭据',
  'local-identity': '本机用户名或机器标识',
  'local-path': '本机绝对路径',
  'identity-metadata': 'Git 或 GitHub 身份元数据',
  location: '地址、坐标、地区或时区线索',
}
const SECRET_RULES = recommendedRules.filter(rule => !rule.meta.id.includes('filter-comments')).map(rule => ({ id: rule.meta.id, rule }))

/** No matched value, source excerpt, path, or credential is included in this error. */
export class PrivacyError extends Error {
  constructor(code, categories = []) {
    super(code === 'LOCAL_SENSITIVE_CONTENT_BLOCKED'
      ? '已在本机拦截，未发送此项内容：' + categories.map(category => LABELS[category]).join('、') + '。请在本机移除敏感信息后重试。'
      : '本机敏感信息检查不可用，已停止发送。请先修复本机检查服务。')
    this.code = code
    this.categories = categories
  }
}

/** Decode common textual escapes locally; arbitrary encrypted or encoded payloads are not interpreted. */
export function textViews(text) {
  const views = new Set([text.normalize('NFKC')])
  for (let round = 0; round < 2; round += 1) {
    for (const value of [...views]) {
      let decoded = value.replace(/\\u\{([a-f\d]{1,6})\}|\\u([a-f\d]{4})|\\x([a-f\d]{2})/gi, (all, a, b, c) => {
        const point = Number.parseInt(a || b || c, 16)
        return point <= 0x10ffff ? String.fromCodePoint(point) : all
      }).replace(/\\\//g, '/').replace(/&#(?:x([a-f\d]+)|(\d+));/gi, (all, hex, decimal) => {
        const point = hex ? Number.parseInt(hex, 16) : Number(decimal)
        return point <= 0x10ffff ? String.fromCodePoint(point) : all
      })
      try { decoded = decodeURIComponent(decoded) } catch (error) { /* Malformed percent escapes retain the other decoded forms. */ }
      views.add(decoded.normalize('NFKC'))
    }
  }
  return [...views]
}

function privateAddress(value) {
  try {
    let address = ipaddr.parse(value.split('%')[0])
    if (address.kind() === 'ipv6' && address.isIPv4MappedAddress()) address = address.toIPv4Address()
    if (['loopback', 'unspecified', 'broadcast'].includes(address.range())) return false
    const examples = address.kind() === 'ipv4' ? ['192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24'] : ['2001:db8::/32']
    return !examples.some(cidr => address.match(ipaddr.parseCIDR(cidr)))
  } catch (error) { return false }
}

function inspectMetadata(text, policy, categories) {
  const lower = text.toLowerCase()
  for (const item of policy.identifiers) {
    if (lower.includes(item.value.toLowerCase())) categories.add(item.category)
  }
  const addresses = text.match(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])|(?<![\w:])(?:[a-f\d]{0,4}:){2,}[a-f\d:.%]+/gi) || []
  if (addresses.some(privateAddress)) categories.add('network-address')
  if (/\b(?:nameservers?|dns[_-]?(?:servers?|resolvers?)|dnsServers)\b\s*(?:\[\d+\])?\s*[:=]|\bnameserver\s+\S+/i.test(text)) categories.add('dns-configuration')
  if (/(?:\/Users\/[^/\s"']+|\/home\/[^/\s"']+|[a-z]:[\\/]Users[\\/][^\\/\s"']+|file:\/\/\/Users\/)/i.test(text)) categories.add('local-path')
  // These exports remain identifying after being copied outside a denied .git directory.
  if (/\b[A-Z\d.!#$%&'*+/=?^_`{|}~-]+@[A-Z\d](?:[A-Z\d.-]*[A-Z\d])?\.[A-Z]{2,}\b/i.test(text)
    || /^(?:author|committer)\s+.+\s+\d+\s+[+-]\d{4}\s*$/im.test(text)
    || /^(?:Author|Commit|Signed-off-by|Co-authored-by):\s*\S/im.test(text)
    || /^\s*\[(?:user|remote\s+["'][^"']+["'])\]\s*$/im.test(text)
    || /^\s*(?:user\.(?:name|email|signingkey)|github\.user|remote\.[^\s=]+\.(?:url|pushurl))\s*=/im.test(text)
    || /^\s*\S+\s+(?:https?:\/\/|ssh:\/\/|git@)\S+\s+\((?:fetch|push)\)\s*$/im.test(text)
    || /-----BEGIN PGP SIGNATURE-----|^(?:ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+\S+/im.test(text)
    || /\bLogged in to github\.com account\s+\S+/i.test(text)
    || /^github\.com:\s*$[\s\S]*^\s+user:\s*\S+/im.test(text)
    || /["'](?:login|full_name)["']\s*:\s*["'][^"'\r\n]+["']/i.test(text)
    || /https?:\/\/(?:api\.)?github\.com\/(?:users\/[^\s/#?"'<>]+|[a-z\d-]+(?=[/#?\s"'<>]|$)(?!\/[a-z\d_.-]+))/i.test(text)
    || /https?:\/\/avatars\.githubusercontent\.com\/u\/\d+/i.test(text)) categories.add('identity-metadata')
  // A numeric offset is a location clue, not proof of a person's physical location.
  if (/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?([+-](?:0\d|1[0-4]):?[0-5]\d)\b/.test(text)
    || /\b\d\d:\d\d:\d\d\s+[+-](?:0\d|1[0-4])[0-5]\d\b/.test(text)
    || /\b\d\d:\d\d:\d\d\s+\d{4}\s+[+-](?:0\d|1[0-4])[0-5]\d\b/.test(text)
    || /^\s*["']?[+-](?:0\d|1[0-4]):?[0-5]\d["']?\s*$/m.test(text)
    || /^(?:author|committer)\s+.+\s+\d+\s+[+-]\d{4}\s*$/im.test(text)
    || /\b(?:AuthorDate|CommitDate|timezone|utc[_-]?offset|tz[_-]?offset)["']?\s*[:=]\s*["']?[+-](?:0\d|1[0-4]):?[0-5]\d\b/i.test(text)) categories.add('location')
  if (/\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z_]+(?:\/[A-Za-z_]+)?\b/.test(text)
    || /(?:家庭住址|我的住址|实际所在地|我住在|本人位于|我(?:目前|现在)?在|本机位于|本机所在地|当前位置|现居地|中国本地(?:电脑|计算机|Mac)|my (?:home )?address|I live in|I am located in)\s*[:：=]?\s*[^\s"'<>]{2,}/i.test(text)
    || /(?<![\p{L}\p{N}_-])["']?(?:country(?:_code)?|location|home_city|current_city|current_location|home_address|street_address|local_timezone)["']?\s*[:=]\s*["'][^"'\r\n]{2,}["']/iu.test(text)
    || /(?<![\p{L}\p{N}_-])["']?(?:latitude|longitude|GPSLatitude|GPSLongitude|lat|lng|lon|home_address|street_address|local_timezone)["']?\s*[:=]\s*["']?[-+\d\p{L}][^\r\n,;}]{3,}/iu.test(text)) categories.add('location')
  for (const match of text.matchAll(/(?<![\d.])([-+]?\d{1,2}\.\d{4,})\s*[,，]\s*([-+]?\d{1,3}\.\d{4,})(?![\d.])/g)) {
    if (Math.abs(Number(match[1])) <= 90 && Math.abs(Number(match[2])) <= 180) categories.add('location')
  }
  if (/-----BEGIN (?:[A-Z ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|\bBearer\s+[a-z\d._~+/=-]{8,}|\bsk-(?:ant-[a-z\d-]+-)?[a-z\d_-]{20,}|\beyJ[a-z\d_-]{8,}\.[a-z\d_-]{8,}\.[a-z\d_-]{8,}/i.test(text)) categories.add('credential')
  if (/\b(?:https?|ssh):\/\/[^\s/:@]+:[^\s/@]+@/i.test(text)
    || /(?:^|\s)(?:password|passwd)\s+(?!\$|<)[^\s]{4,}/i.test(text) && /(?:^|\s)machine\s+\S+[\s\S]*\blogin\s+\S+/i.test(text)) categories.add('credential')
  const assignments = /["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|passphrase|authorization)["']?\s*[:=]\s*["'`]([^"'`\r\n]{4,})["'`]/gi
  for (const match of text.matchAll(assignments)) {
    if (!/^(?:example|dummy|test|changeme|your[_-].*|\$\{[^}]+\}|<[^>]+>)$/i.test(match[1])) categories.add('credential')
  }
  for (const match of text.matchAll(/(?:^|\n)\s*(?:export\s+)?[A-Z_]*(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|CLIENT_SECRET|PASSWORD|SECRET_KEY)\s*=\s*([^\s"'`#][^\r\n]*)/g)) {
    const value = match[1].trim()
    if (value.length >= 4 && !/^(?:example|dummy|test|changeme|your[_-].*|\$\{[^}]+\}|<[^>]+>)$/i.test(value)) categories.add('credential')
  }
  if (containsFingerprint(text, policy.credentials, Buffer.from(policy.salt, 'base64'))) categories.add('credential')
}

/** Construct an independent checker; it has no networking or credential-file discovery. */
export function createChecker(config, { now = Date.now } = {}) {
  if (!config || !config.policyPath?.startsWith('/') || !Number.isSafeInteger(config.maxPolicyAgeMs) || config.maxPolicyAgeMs <= 0 || !Number.isSafeInteger(config.maxTextBytes) || config.maxTextBytes <= 0 || !Number.isSafeInteger(config.cacheEntries) || config.cacheEntries < 0) throw new PrivacyError('LOCAL_PRIVACY_CHECK_UNAVAILABLE')
  const cache = new Map()
  let cachedPolicy, stamp
  const policy = async () => {
    try {
      const stat = await lstat(config.policyPath)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > 2097152) throw Error('Invalid private policy file')
      const next = `${stat.ino}:${stat.mtimeMs}:${stat.size}`
      if (next !== stamp) {
        const value = JSON.parse(await readFile(config.policyPath, 'utf8'))
        if (value.version !== 1 || !Number.isSafeInteger(value.generatedAt) || typeof value.revision !== 'string' || typeof value.salt !== 'string' || Buffer.from(value.salt, 'base64').length !== 32 || !Array.isArray(value.identifiers) || !Array.isArray(value.credentials)) throw Error('Invalid policy fields')
        if (value.identifiers.some(item => !LABELS[item.category] || typeof item.value !== 'string' || item.value.length < 3) || value.credentials.some(item => !Number.isSafeInteger(item.length) || item.length < 4 || item.length > 16384 || !Number.isSafeInteger(item.rolling) || !/^[a-f\d]{64}$/.test(item.hmac))) throw Error('Invalid policy entries')
        cachedPolicy = value; stamp = next; cache.clear()
      }
      if (now() - cachedPolicy.generatedAt > config.maxPolicyAgeMs || cachedPolicy.generatedAt - now() > 30000) throw Error('Stale policy')
      return cachedPolicy
    } catch (error) { throw new PrivacyError('LOCAL_PRIVACY_CHECK_UNAVAILABLE') }
  }
  const check = async (text) => {
    const baseline = await policy()
    if (typeof text !== 'string' || Buffer.byteLength(text) > config.maxTextBytes) throw new PrivacyError('LOCAL_PRIVACY_CHECK_UNAVAILABLE')
    const digest = createHash('sha256').update(text).digest('hex')
    if (cache.has(digest)) return cache.get(digest)
    const categories = new Set()
    for (const view of textViews(text)) {
      inspectMetadata(view, baseline, categories)
      const result = await lintSource({
        source: { content: view, contentType: 'text', filePath: 'local-sensitive-input.txt' },
        options: { config: { rules: SECRET_RULES }, maskSecrets: true, noPhysicFilePath: true },
      })
      if (result.messages.length > 0) categories.add('credential')
    }
    const result = [...categories].sort()
    if (config.cacheEntries > 0) {
      cache.set(digest, result)
      if (cache.size > config.cacheEntries) cache.delete(cache.keys().next().value)
    }
    return result
  }
  return {
    check,
    async assertSafe(text, { operation = 'outbound' } = {}) {
      let categories
      try { categories = await check(text) }
      catch (error) { throw new PrivacyError('LOCAL_PRIVACY_CHECK_UNAVAILABLE') }
      if (categories.length === 0) return
      if (config.auditPath) {
        try { await appendFile(config.auditPath, JSON.stringify({ time: new Date(now()).toISOString(), operation, categories, code: 'LOCAL_SENSITIVE_CONTENT_BLOCKED' }) + '\n', { mode: 0o600 }) }
        catch (error) { throw new PrivacyError('LOCAL_PRIVACY_CHECK_UNAVAILABLE') }
      }
      throw new PrivacyError('LOCAL_SENSITIVE_CONTENT_BLOCKED', categories)
    },
  }
}
