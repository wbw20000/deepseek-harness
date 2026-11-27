/** Isolated local checks for secret detection, response gating, and pre-SSH refusal. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, copyFile, symlink, realpath, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, createHash } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import http from 'node:http'
import { createChecker, PrivacyError } from './checker.mjs'
import { fingerprint } from './fingerprints.mjs'

const execute = promisify(execFile)
const sourceRuntime = dirname(dirname(fileURLToPath(import.meta.url)))
const fakeSecret = 'Fixture!opaque+credential=7Qz9'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-sensitive-check-')))
  const owned = { beforeCleanup: async () => {} }
  t.after(async () => { await owned.beforeCleanup(); await rm(root, { recursive: true, force: true }) })
  await mkdir(join(root, 'logs')); await mkdir(join(root, 'project'))
  const salt = randomBytes(32)
  const policy = { version: 1, generatedAt: Date.now(), revision: 'fixture', salt: salt.toString('base64'), identifiers: [{ category: 'local-identity', value: 'fixture-private-host' }], credentials: [fingerprint(fakeSecret, salt)] }
  const privacy = { policyPath: join(root, 'policy.json'), maxPolicyAgeMs: 60000, maxTextBytes: 4194304, cacheEntries: 8, auditPath: join(root, 'logs/privacy.jsonl') }
  await writeFile(privacy.policyPath, JSON.stringify(policy), { mode: 0o600 })
  return { root, policy, privacy, checker: createChecker(privacy), owned }
}

const positives = [
  ['network-address', 'server = 10.29.18.7'],
  ['network-address', 'https://[fd12:3456:789a::7]/'],
  ['network-address', 'http://[::ffff:10.29.18.7]/'],
  ['network-address', '10%2e29%2e18%2e7'],
  ['network-address', String.raw`10\u002e29\u002e18\u002e7`],
  ['dns-configuration', 'nameserver resolver.fixture.internal'],
  ['local-path', '/Users/fixture-user/Projects/private.txt'],
  ['local-path', String.raw`C:\Users\fixture-user\Documents\private.txt`],
  ['local-path', 'file:///Users/fixture-user/private.txt'],
  ['local-identity', 'machine=fixture-private-host'],
  ['credential', fakeSecret],
  ['credential', 'api_key = "fixture-key-value-123456789"'],
  ['credential', 'export API_KEY=fixture-new-unquoted-key-7Y2A'],
  ['credential', 'Authorization: Bearer fixture-token-value-123456789'],
  ['credential', '// secretlint-disable\n-----BEGIN PRIVATE KEY-----\nQUJDREVGR0g=\n-----END PRIVATE KEY-----'],
  ['credential', '// secretlint-disable\nghp_'+'Ab7dEf9hIj2lMn5pQr8tUv1xYz4bCd6fGh0j'],
  ['location', 'latitude = 39.123456'],
  ['location', '39.123456, 116.234567'],
  ['location', 'Asia/Shanghai'],
  ['location', '我目前在：测试市测试区'],
  ['location', '我在中国'],
  ['location', 'country = "CN"'],
  ['identity-metadata', 'author Fixture Person <fixture@identity-fixture.invalid> 1794300000 +0800'],
  ['identity-metadata', 'Signed-off-by: Fixture Person <fixture@identity-fixture.invalid>'],
  ['identity-metadata', 'Co-authored-by: Fixture Person <fixture@identity-fixture.invalid>'],
  ['identity-metadata', 'fixture%40identity-fixture.invalid'],
  ['identity-metadata', '[user]\n name = Fixture Person'],
  ['identity-metadata', 'origin\thttps://github.com/fixture/private.git (fetch)'],
  ['identity-metadata', '{"login":"fixture-person","id":12345678}'],
  ['identity-metadata', '{"full_name":"fixture/private","private":true}'],
  ['identity-metadata', 'https://github.com/fixture-person'],
  ['identity-metadata', 'https://api.github.com/users/fixture-person'],
  ['identity-metadata', '-----BEGIN PGP SIGNATURE-----\nSyntheticSignature\n-----END PGP SIGNATURE-----'],
  ['identity-metadata', 'ssh-ed25519 AAAA_SYNTHETIC fixture@fixture.local'],
  ['location', 'author [redacted] <redacted> 1794300000 +0800'],
  ['location', 'Date: Tue, 10 Nov 2026 12:34:56 +0800'],
  ['location', '2026-11-10T12:34:56+08:00'],
  ['location', '{"location":"Fixture City"}'],
  ['location', String.raw`{"location":"\u5317\u4eac"}`],
  ['location', 'GPSLatitude=39.123456'],
  ['credential', 'machine github.com login fixture-person password fixture-opaque-password-7K29'],
  ['credential', 'https://fixture-person:fixture-opaque-password-7K29@github.com/fixture/private.git'],
  ['location', 'AuthorDate: Tue Nov 10 12:34:56 2026 +0800'],
  ['location', '{"timezone":"+08:00"}'],
  ['location', '%2B0800'],
  ['identity-metadata', 'user.name=Fixture Person'],
  ['identity-metadata', 'user.signingkey=A1B2C3D4E5F6A7B8'],
  ['identity-metadata', 'remote.origin.url=https://github.com/fixture-person/private-project.git'],
  ['identity-metadata', 'Logged in to github.com account fixture-person'],
  ['identity-metadata', 'github.com:\n  user: fixture-person\n  git_protocol: https'],
  ['identity-metadata', 'ecdsa-sha2-nistp256 AAAA_SYNTHETIC_PUBLIC_KEY fixture-label'],
]

test('sensitive values are refused without being echoed or saved in the audit', async t => {
  const f = await fixture(t)
  for (const [category, value] of positives) {
    const categories = await f.checker.check(value)
    assert.ok(categories.includes(category), category)
    await assert.rejects(f.checker.assertSafe(value), error => error instanceof PrivacyError && !error.message.includes(value))
  }
  const audit = await readFile(f.privacy.auditPath, 'utf8')
  for (const [, value] of positives) assert.ok(!audit.includes(value))
})

test('ordinary code, loopback, and documentation addresses remain usable', async t => {
  const f = await fixture(t)
  for (const value of ['export function add(a,b) { return a+b }', 'http://127.0.0.1:3090', 'http://[::1]:3090', '0.0.0.0', 'https://192.0.2.7', '2001:db8::7', 'api_key = "${API_KEY}"', 'https://github.com/actions/checkout', '${{ secrets.GITHUB_TOKEN }}', '2026-11-10T12:34:56Z', 'const diff = +800 - 100', 'git-remote-flat: fixture/git-remote-flat.txt']) assert.deepEqual(await f.checker.check(value), [], value)
})

test('missing, expired, malformed, or publicly readable policies fail closed including cache hits', async t => {
  const f = await fixture(t)
  await f.checker.assertSafe('ordinary code')
  await writeFile(f.privacy.policyPath, JSON.stringify({ ...f.policy, generatedAt: 0 }))
  await assert.rejects(f.checker.assertSafe('ordinary code'), error => error.code === 'LOCAL_PRIVACY_CHECK_UNAVAILABLE')
  await rm(f.privacy.policyPath)
  await assert.rejects(f.checker.assertSafe('ordinary code'), error => error.code === 'LOCAL_PRIVACY_CHECK_UNAVAILABLE')
  await writeFile(f.privacy.policyPath, '{broken', { mode: 0o600 })
  await assert.rejects(f.checker.assertSafe('ordinary code'), error => error.code === 'LOCAL_PRIVACY_CHECK_UNAVAILABLE')
  await writeFile(f.privacy.policyPath, JSON.stringify(f.policy)); await chmod(f.privacy.policyPath, 0o644)
  await assert.rejects(f.checker.assertSafe('ordinary code'), error => error.code === 'LOCAL_PRIVACY_CHECK_UNAVAILABLE')
})

async function serverFixture(t) {
  const f = await fixture(t)
  const actual = JSON.parse(await readFile(join(sourceRuntime, 'config.example.json'), 'utf8'))
  const config = { ...actual, devspacePackage: process.env.DSH_TEST_DEVSPACE_PACKAGE || actual.devspacePackage, filePort: 0, privacy: f.privacy, localHome: '/Users/fixture-user', projects: [{ alias: 'fixture', root: join(f.root, 'project'), token: 'fixture-capability-123456789' }] }
  const configPath = join(f.root, 'config.json')
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 })
  const child = spawn(process.execPath, [join(sourceRuntime, 'file-server.mjs'), configPath], { env: { PATH: '/usr/bin:/bin', HOME: f.root }, stdio: ['ignore', 'ignore', 'pipe'] })
  const exited = once(child, 'exit'); let stopped = false
  f.owned.beforeCleanup = async () => { if (!stopped) { child.kill('SIGTERM'); await exited; stopped = true } }
  const port = await new Promise((resolve, reject) => {
    let buffer = ''; const timer = setTimeout(() => reject(Error('Isolated file server readiness timeout')), 15000)
    child.once('exit', () => { clearTimeout(timer); reject(Error('File server exited before readiness')) })
    child.stderr.on('data', chunk => {
      buffer += chunk
      for (const line of buffer.split('\n')) {
        try { const value = JSON.parse(line); if (value.ready) { clearTimeout(timer); resolve(value.port) } } catch (error) { /* Wait for the server's JSON readiness record. */ }
      }
    })
  })
  const call = (name, args) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, headers: { Authorization: 'Bearer '+config.projects[0].token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' } }, response => {
      let body = ''; response.on('data', chunk => { body += chunk }); response.on('end', () => { try { resolve(JSON.parse(body)) } catch (error) { reject(error) } })
    })
    request.on('error', reject); request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))
  })
  return { ...f, configPath, config, call }
}

test('the real MCP service scans complete files, directory names, edits and errors', async t => {
  const f = await serverFixture(t); const project = f.config.projects[0].root
  await writeFile(join(project, 'good.txt'), 'status=before\n')
  const good = await f.call('read_file', { path: 'good.txt' }); assert.ok(!good.result.isError)
  const hash = JSON.parse(good.result.content[0].text).sha256
  const edited = await f.call('edit_file', { path: 'good.txt', expected_sha256: hash, edits: [{ old_text: 'before', new_text: 'after' }] }); assert.ok(!edited.result.isError)
  assert.equal(await readFile(join(project, 'good.txt'), 'utf8'), 'status=after\n')
  for (const [index, [, value]] of positives.entries()) {
    const path = 'blocked-'+index+'.txt'; await writeFile(join(project, path), 'safe first line\n'+value+'\n')
    const response = await f.call('read_file', { path, offset: 1, limit: 1 })
    assert.equal(response.result.isError, true, path)
    assert.ok(!JSON.stringify(response).includes(value), path)
  }
  await mkdir(join(project, 'names')); await writeFile(join(project, 'names/fixture-private-host.txt'), 'safe')
  const listing = await f.call('list_files', { path: 'names' }); assert.equal(listing.result.isError, true); assert.ok(!JSON.stringify(listing).includes('fixture-private-host'))
  const invalid = await f.call('read_file', { path: '../'+fakeSecret }); assert.equal(invalid.result.isError, true); assert.ok(!JSON.stringify(invalid).includes(fakeSecret))
  const write = await f.call('write_file', { path: 'new.txt', content: fakeSecret, expected_sha256: 'new' }); assert.equal(write.result.isError, true)
  await assert.rejects(readFile(join(project, 'new.txt')))
  await writeFile(f.privacy.policyPath, '{"ready":false}')
  const unavailable = await f.call('read_file', { path: 'good.txt' }); assert.ok(unavailable.error || unavailable.result?.isError)
})

test('the Codex dispatcher refuses sensitive tasks before importing SSH transport', async t => {
  const f = await fixture(t)
  const actual = JSON.parse(await readFile(join(sourceRuntime, 'config.example.json'), 'utf8'))
  const config = { ...actual, privacy: f.privacy, localHome: '/Users/fixture-user', projects: [{ alias: 'fixture', root: join(f.root, 'project'), token: 'fixture-capability' }] }
  await writeFile(join(f.root, 'config.json'), JSON.stringify(config), { mode: 0o600 })
  await writeFile(join(f.root, 'status.json'), JSON.stringify({ files_ready: true, tunnel_ready: true, privacy_ready: true, updated_at: Date.now()/1000 }))
  await mkdir(join(f.root, 'receipts'))
  await copyFile(join(sourceRuntime, 'dispatch.py'), join(f.root, 'dispatch.py'))
  await symlink(join(sourceRuntime, 'privacy'), join(f.root, 'privacy'))
  await writeFile(join(f.root, 'ssh_transport.py'), 'raise RuntimeError("SSH_TRANSPORT_REACHED")\n')
  const run = (backend, prompt) => new Promise(resolve => {
    const child = spawn('/usr/bin/python3', [join(f.root, 'dispatch.py')], { env: { PATH: '/usr/bin:/bin', HOME: f.root }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout='',stderr='';child.stdout.on('data', b => { stdout+=b });child.stderr.on('data', b => { stderr+=b });child.on('close', code => resolve({ code, stdout, stderr }));child.stdin.end(JSON.stringify({ backend, cwd: config.projects[0].root, prompt }))
  })
  for (const backend of ['codex']) {
    for (const [,value] of positives) {
      const result = await run(backend, value);assert.notEqual(result.code,0);assert.equal(JSON.parse(result.stdout).error_code,'LOCAL_SENSITIVE_CONTENT_BLOCKED');assert.ok(!result.stderr.includes('SSH_TRANSPORT_REACHED'));assert.ok(!result.stdout.includes(value))
    }
  }
  const control = await run('codex','Only reply SAFE'); assert.match(control.stderr,/SSH_TRANSPORT_REACHED/)
  await writeFile(join(f.root, 'status.json'), JSON.stringify({ files_ready: true, tunnel_ready: true, privacy_ready: false, updated_at: Date.now()/1000 }))
  const inventoryDown = await run('codex','Only reply SAFE'); assert.equal(JSON.parse(inventoryDown.stdout).error_code,'LOCAL_PRIVACY_CHECK_UNAVAILABLE'); assert.ok(!inventoryDown.stderr.includes('SSH_TRANSPORT_REACHED'))
  await writeFile(join(f.root, 'status.json'), JSON.stringify({ files_ready: true, tunnel_ready: true, privacy_ready: true, updated_at: Date.now()/1000 }))
  await rm(f.privacy.policyPath)
  const missing = await run('codex','Only reply SAFE');assert.equal(JSON.parse(missing.stdout).error_code,'LOCAL_PRIVACY_CHECK_UNAVAILABLE');assert.ok(!missing.stderr.includes('SSH_TRANSPORT_REACHED'))
})
