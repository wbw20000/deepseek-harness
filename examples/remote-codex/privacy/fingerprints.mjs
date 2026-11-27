/** Exact credential matching without keeping credential plaintext in the policy file. */
import { createHmac } from 'node:crypto'

const BASE = 257

/** Build a local keyed fingerprint; the rolling checksum only filters candidate windows. */
export function fingerprint(value, salt) {
  let rolling = 0
  for (let index = 0; index < value.length; index += 1) rolling = (Math.imul(rolling, BASE) + value.charCodeAt(index)) >>> 0
  return { length: value.length, rolling, hmac: createHmac('sha256', salt).update(value).digest('hex') }
}

/** Confirm matching windows with HMAC so checksum collisions cannot create a match. */
export function containsFingerprint(text, records, salt) {
  const groups = new Map()
  for (const record of records) {
    if (record.length > text.length) continue
    if (!groups.has(record.length)) groups.set(record.length, new Map())
    const hashes = groups.get(record.length)
    if (!hashes.has(record.rolling)) hashes.set(record.rolling, new Set())
    hashes.get(record.rolling).add(record.hmac)
  }
  if (groups.size === 0) return false
  const prefix = new Uint32Array(text.length + 1)
  for (let index = 0; index < text.length; index += 1) prefix[index + 1] = (Math.imul(prefix[index], BASE) + text.charCodeAt(index)) >>> 0
  for (const [length, hashes] of groups) {
    let power = 1
    for (let index = 0; index < length; index += 1) power = Math.imul(power, BASE) >>> 0
    for (let start = 0; start + length <= text.length; start += 1) {
      const rolling = (prefix[start + length] - Math.imul(prefix[start], power)) >>> 0
      const candidates = hashes.get(rolling)
      if (candidates && candidates.has(createHmac('sha256', salt).update(text.slice(start, start + length)).digest('hex'))) return true
    }
  }
  return false
}
