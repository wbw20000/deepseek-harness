/** Private stdin checker for the dispatcher; never prints inspected input or matched values. */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChecker, PrivacyError } from './checker.mjs'

try {
  const runtime = dirname(dirname(fileURLToPath(import.meta.url)))
  const configPath = process.argv[2] || join(runtime, 'config.json')
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const chunks = []; let length = 0
  for await (const chunk of process.stdin) {
    length += chunk.length
    if (length > config.privacy.maxTextBytes * 2) throw Error('Scanner input exceeds its bound')
    chunks.push(chunk)
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!Array.isArray(input.texts) || input.texts.length > 10) throw Error('Invalid scanner input')
  const checker = createChecker(config.privacy)
  for (const text of input.texts) await checker.assertSafe(text, { operation: 'task' })
  process.stdout.write('{"allowed":true}\n')
} catch (error) {
  const safe = error instanceof PrivacyError ? error : new PrivacyError('LOCAL_PRIVACY_CHECK_UNAVAILABLE')
  process.stdout.write(JSON.stringify({ allowed: false, code: safe.code, categories: safe.categories, message: safe.message }) + '\n')
}
