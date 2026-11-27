/** Trusted Mac-only inventory refresh; no remote call and no plaintext credential output. */
import { readFile, writeFile, rename, mkdir, lstat, readdir } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { hostname, userInfo } from 'node:os'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'yaml'
import { fingerprint } from './fingerprints.mjs'

const runtime = dirname(dirname(fileURLToPath(import.meta.url)))
let policyPath
try {
  const config = JSON.parse(await readFile(join(runtime, 'config.json'), 'utf8'))
  const settings = config.privacy
  if (!settings?.policyPath || !settings.customTermsPath || !settings.saltPath) throw Error('Privacy policy paths are required')
  policyPath = settings.policyPath
  const identifiers = new Map(), secrets = new Set(), sources = new Set()
  const add = (value, category) => {
    if (typeof value === 'string' && value.trim().length >= 3) identifiers.set(category + ':' + value.normalize('NFKC').toLowerCase(), { category, value: value.trim().normalize('NFKC') })
  }
  add(userInfo().username, 'local-identity'); add(hostname(), 'local-identity'); add(config.localHome, 'local-path')
  add(Intl.DateTimeFormat().resolvedOptions().timeZone, 'location')
  for (const option of ['LocalHostName', 'ComputerName']) {
    const value = execFileSync('/usr/sbin/scutil', ['--get', option], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    add(value, 'local-identity')
    if (option === 'LocalHostName') add(value + '.local', 'local-identity')
  }
  const dns = execFileSync('/usr/sbin/scutil', ['--dns'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
  for (const match of dns.matchAll(/(?:search domain\[\d+\]|domain)\s*:\s*(\S+)/g)) {
    if (!['local', 'lan', 'home', 'arpa'].includes(match[1]) && match[1].length >= 4) add(match[1], 'dns-configuration')
  }
  const secretName = /(?:secret|password|passwd|passphrase|token|api[_-]?key|authorization|cookie|^access$|^refresh$|^value$)/i
  const visit = (value, key = '') => {
    if (typeof value === 'string' && secretName.test(key) && value.length >= 4 && value.length <= 16384 && !/^https?:\/\//.test(value)) secrets.add(value.normalize('NFKC'))
    else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) visit(item, name)
  }
  for (const project of config.projects) secrets.add(project.token)
  for (const [key, value] of Object.entries(process.env)) if (secretName.test(key) && value.length >= 4 && value.length <= 16384) secrets.add(value.normalize('NFKC'))
  const home = config.localHome
  const addGitIdentity = (value, key) => {
    add(value, 'local-identity')
    if (key === 'user.email') {
      const handle = value.match(/^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i)?.[1]
      if (handle) add(handle, 'local-identity')
    }
  }
  for (const root of [null, ...config.projects.map(project => project.root)]) {
    for (const key of ['user.name', 'user.email', 'github.user']) {
      let value
      try {
        value = execFileSync('/usr/bin/git', [...(root ? ['-C', root] : []), 'config', ...(root ? [] : ['--global']), '--get', key], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      } catch (error) {
        if (error.status === 1) continue // Git returns 1 when this optional setting is absent.
        throw error
      }
      addGitIdentity(value, key)
    }
  }
  const ghHosts = join(home, '.config/gh/hosts.yml')
  try {
    const stat = await lstat(ghHosts)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 5242880) throw Error('Unsupported GitHub credential source')
    const hosts = yaml.parse(await readFile(ghHosts, 'utf8'))
    for (const host of Object.values(hosts || {})) {
      if (!host || typeof host !== 'object') continue
      add(host.user, 'local-identity')
      for (const account of Object.keys(host.users || {})) add(account, 'local-identity')
    }
    visit(hosts); sources.add(ghHosts)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const files = settings.credentialFiles
  if (!Array.isArray(files) || !files.length) throw Error('Configure local credential sources')
  for (const path of files) {
    let content
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 5242880) throw Error('Unsupported credential source')
      content = await readFile(path, 'utf8')
    } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    if (path.endsWith('.env')) {
      for (const line of content.split('\n')) {
        const match = line.match(/^\s*(?:export\s+)?([\w]+)\s*=\s*(.*)\s*$/)
        if (match) visit(match[2].replace(/^(['"])(.*)\1$/, '$2'), match[1])
      }
    } else visit(path.endsWith('.json') ? JSON.parse(content) : yaml.parse(content))
    sources.add(path)
  }
  const custom = JSON.parse(await readFile(settings.customTermsPath, 'utf8'))
  for (const value of custom.locations) add(value, 'location')
  for (const value of custom.identifiers) add(value, 'local-identity')
  for (const value of custom.secrets) if (typeof value === 'string' && value.length >= 4 && value.length <= 16384) secrets.add(value.normalize('NFKC'))
  let salt
  try {
    const stat = await lstat(settings.saltPath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error('Invalid private HMAC key')
    salt = await readFile(settings.saltPath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    salt = randomBytes(32); await writeFile(settings.saltPath, salt, { mode: 0o600, flag: 'wx' })
  }
  if (salt.length !== 32) throw Error('Invalid HMAC key length')
  const policy = { version: 1, revision: randomUUID(), generatedAt: Date.now(), salt: salt.toString('base64'), identifiers: [...identifiers.values()], credentials: [...secrets].map(value => fingerprint(value, salt)) }
  await mkdir(dirname(settings.policyPath), { recursive: true, mode: 0o700 })
  const temp = settings.policyPath + '.' + randomUUID()
  await writeFile(temp, JSON.stringify(policy) + '\n', { mode: 0o600, flag: 'wx' })
  await rename(temp, settings.policyPath)
  process.stdout.write(JSON.stringify({ ready: true, generatedAt: policy.generatedAt, identifierCount: policy.identifiers.length, credentialFingerprintCount: policy.credentials.length, credentialSourceCount: sources.size }) + '\n')
} catch (error) {
  if (policyPath) {
    try {
      const temp = policyPath + '.' + randomUUID()
      await writeFile(temp, '{"ready":false}\n', { mode: 0o600, flag: 'wx' })
      await rename(temp, policyPath)
    } catch (writeError) { /* Existing policy expiry still prevents indefinite use after a filesystem failure. */ }
  }
  process.stdout.write('{"ready":false,"code":"LOCAL_PRIVACY_INVENTORY_UNAVAILABLE"}\n')
  process.exitCode = 1
}
