/** Project-only MCP facade backed by DevSpace's file tools. */
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readFile, readdir, lstat, realpath, appendFile } from 'node:fs/promises'
import { resolve, relative, sep, join, dirname } from 'node:path'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createChecker, PrivacyError } from './privacy/checker.mjs'

const runtime = process.argv[2] ? dirname(resolve(process.argv[2])) : import.meta.dirname
const config = JSON.parse(await readFile(process.argv[2] || join(runtime, 'config.json'), 'utf8'))
const privacy = createChecker(config.privacy)
const require = createRequire(join(config.devspacePackage, 'package.json'))
const load = (name) => import(pathToFileURL(require.resolve(name)).href)
const { McpServer } = await load('@modelcontextprotocol/sdk/server/mcp.js')
const { WebStandardStreamableHTTPServerTransport } = await load('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js')
const z = await load('zod/v4')
const { readFileTool, writeFileTool, editFileTool } = await import(pathToFileURL(join(config.devspacePackage, 'dist/pi-tools.js')).href)
const denied = new Set(config.deniedComponents)
const locks = new Map()
const sha = (value) => createHash('sha256').update(value).digest('hex')
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

function permittedName(name) {
  const lower = name.toLowerCase()
  return !denied.has(lower) && !lower.startsWith('.env') && !/\.(pem|p12|pfx|key|keystore|sqlite|sqlite3|db|log)$/i.test(lower)
    && !/^(id_rsa|id_ed25519|credentials(?:\..*)?|secrets?(?:\..*)?)$/i.test(lower)
}

function writableName(name) {
  if (name.split('/').some((part) => ['.agents', 'agents.md', 'claude.md', 'skill.md'].includes(part.toLowerCase()))) throw Error('Agent instructions require a local human edit.')
}

async function checked(project, name, create = false) {
  if (typeof name !== 'string' || !name || name.length > 1024 || name.includes('\0') || name.includes('\\') || name.startsWith('/') || name.startsWith('~')) throw Error('Relative project paths are required.')
  await privacy.assertSafe(name, { operation: 'file-path' })
  const parts = name.split('/')
  if (parts.some((part) => part === '..' || !permittedName(part))) throw Error('This path is not available to the remote agent.')
  const root = project.root
  if ((await lstat(root)).isSymbolicLink() || await realpath(root) !== root) throw Error('Project root changed; access is closed.')
  const target = resolve(root, name)
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith('..' + sep)) throw Error('Path is outside the project.')
  let current = root
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part)
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink() || stat.isFile() && stat.nlink > 1) throw Error('Links are unavailable through this interface.')
    } catch (error) {
      if (create && error.code === 'ENOENT') continue
      throw error
    }
  }
  return target
}

async function smallFile(path) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > config.maxFileBytes) throw Error('Only bounded text files are available.')
  const data = await readFile(path)
  if (data.includes(0)) throw Error('Binary files are unavailable.')
  new TextDecoder('utf-8', { fatal: true }).decode(data)
  await privacy.assertSafe(data.toString('utf8'), { operation: 'file-content' })
  return data
}

async function locked(path, operation) {
  const previous = locks.get(path) ?? Promise.resolve()
  let release
  const current = new Promise((done) => { release = done })
  locks.set(path, current)
  await previous
  try { return await operation() }
  finally { release(); if (locks.get(path) === current) locks.delete(path) }
}

function safeResult(result, project) {
  if (result.isError) throw Error('DevSpace could not complete this file operation.')
  return { content: result.content.filter((block) => block.type === 'text').map((block) => ({
    type: 'text', text: block.text.replaceAll(project.root, 'project:' + project.alias),
  })) }
}

function serverFor(project) {
  const server = new McpServer({ name: 'restricted-devspace', version: '1.0.0' }, {
    instructions: `Project ${project.alias}. All paths are relative to this project. This server only lists, reads, writes and edits project text files. Local command execution, network inspection, agents, code mode and arbitrary resources are unavailable. Run tests only in your remote isolated environment. Obtain sha256 from read_file before modifying an existing file.`,
  })
  const register = (name, description, inputSchema, action) => server.registerTool(name, {
    description, inputSchema,
  }, async (input) => {
    try {
      const result = await action(input)
      await privacy.assertSafe(JSON.stringify(result), { operation: 'mcp-response' })
      await appendFile(join(runtime, 'logs/file-audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), project: project.alias, tool: name, path: input.path ?? '.', success: true }) + '\n')
      return result
    } catch (error) {
      const reason = error instanceof PrivacyError ? error.message : error.code === 'ENOENT' ? 'The project path does not exist.' : 'The file operation was denied.'
      return { isError: true, content: [{ type: 'text', text: reason }] }
    }
  })
  register('project_info', 'Show the bound project alias and file capability limits.', {}, async () => text({ project: project.alias, local_execution: false, network_tools: false, max_file_bytes: config.maxFileBytes }))
  register('list_files', 'List one project directory, excluding secrets, dependencies and links.', {
    path: z.string().default('.'),
  }, async ({ path }) => {
    const directory = await checked(project, path)
    const entries = await readdir(directory, { withFileTypes: true })
    const visible = []
    for (const entry of entries) {
      if (!permittedName(entry.name) || entry.isSymbolicLink()) continue
      try {
        const target = await checked(project, join(path, entry.name))
        const stat = await lstat(target)
        if (stat.isFile() || stat.isDirectory()) visible.push({ name: entry.name, kind: stat.isDirectory() ? 'directory' : 'file' })
      } catch (error) {
        if (error instanceof PrivacyError) throw error
        /* Omit entries that changed or are blocked by the path policy. */
      }
    }
    return text({ project: project.alias, path, entries: visible.slice(0, config.maxDirectoryEntries), truncated: visible.length > config.maxDirectoryEntries })
  })
  register('read_file', 'Read a project text file and its sha256 for a subsequent edit.', {
    path: z.string(), offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(2000).optional(),
  }, async ({ path, offset, limit }) => {
    const target = await checked(project, path)
    const before = await smallFile(target)
    const result = safeResult(await readFileTool({ path: target, offset, limit }, { cwd: project.root }), project)
    return { content: [{ type: 'text', text: JSON.stringify({ path, sha256: sha(before) }) }, ...result.content] }
  })
  register('write_file', 'Create or replace a project text file. Existing files require the last read sha256; new files require expected_sha256="new".', {
    path: z.string(), content: z.string(), expected_sha256: z.string(),
  }, async ({ path, content, expected_sha256 }) => {
    writableName(path)
    await privacy.assertSafe(content, { operation: 'file-write' })
    const target = await checked(project, path, true)
    if (Buffer.byteLength(content) > config.maxFileBytes || content.includes('\0')) throw Error('The text exceeds the file limits.')
    return locked(target, async () => {
      let before
      try { before = await smallFile(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (before === undefined ? expected_sha256 !== 'new' : sha(before) !== expected_sha256) throw Error('File changed or already exists; read it again before writing.')
      await checked(project, path, true)
      const result = safeResult(await writeFileTool({ path: target, content }, { cwd: project.root }), project)
      return { content: [...result.content, { type: 'text', text: JSON.stringify({ path, sha256: sha(content) }) }] }
    })
  })
  register('edit_file', 'Replace exact text in an existing project file after checking its last read sha256.', {
    path: z.string(), expected_sha256: z.string(), edits: z.array(z.object({ old_text: z.string().min(1), new_text: z.string() })).min(1).max(100),
  }, async ({ path, expected_sha256, edits }) => {
    writableName(path)
    await privacy.assertSafe(JSON.stringify(edits), { operation: 'file-edit' })
    const target = await checked(project, path)
    return locked(target, async () => {
      const before = await smallFile(target)
      if (sha(before) !== expected_sha256) throw Error('File changed; read it again before editing.')
      if (edits.reduce((size, edit) => size + Buffer.byteLength(edit.new_text), before.length) > config.maxFileBytes || edits.some((edit) => edit.new_text.includes('\0'))) throw Error('The edit exceeds the text limits.')
      const result = safeResult(await editFileTool({ path: target, edits: edits.map((edit) => ({ oldText: edit.old_text, newText: edit.new_text })) }, { cwd: project.root }), project)
      return { content: [...result.content, { type: 'text', text: JSON.stringify({ path, sha256: sha(await smallFile(target)) }) }] }
    })
  })
  return server
}

const http = createServer(async (request, response) => {
  if (request.headers.origin || request.headers.host !== `127.0.0.1:${http.address()?.port}`) {
    response.writeHead(403).end(); return
  }
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true,"filesOnly":true}'); return
  }
  if (request.url !== '/mcp' || request.method !== 'POST') { response.writeHead(405).end(); return }
  const supplied = Buffer.from(request.headers.authorization ?? '')
  const project = config.projects.find((item) => {
    const expected = Buffer.from('Bearer ' + item.token)
    return supplied.length === expected.length && timingSafeEqual(supplied, expected)
  })
  if (!project) { response.writeHead(401).end(); return }
  const server = serverFor(project)
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  response.once('close', () => { void transport.close(); void server.close() })
  let body
  try {
    const chunks = []; let length = 0
    for await (const chunk of request) {
      length += chunk.length
      if (length > config.maxRequestBytes) { response.writeHead(413).end(); return }
      chunks.push(chunk)
    }
    const input = Buffer.concat(chunks)
    body = JSON.parse(input.toString('utf8'))
    await server.connect(transport)
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([, value]) => typeof value === 'string'))
    const reply = await transport.handleRequest(new Request(`http://127.0.0.1:${http.address().port}/mcp`, { method: 'POST', headers, body: input }), { parsedBody: body })
    const output = await reply.text()
    await privacy.assertSafe(output, { operation: 'mcp-wire-response' })
    const outputHeaders = Object.fromEntries(reply.headers)
    delete outputHeaders['content-length']
    await privacy.assertSafe(JSON.stringify(outputHeaders), { operation: 'mcp-wire-headers' })
    response.writeHead(reply.status, outputHeaders).end(output)
  } catch (error) {
    if (error instanceof PrivacyError && !response.headersSent) {
      const id = typeof body?.id === 'number' && Number.isFinite(body.id) ? body.id : null
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: error.message } }))
      return
    }
    if (!response.headersSent) response.writeHead(400).end()
  }
})
http.listen(config.filePort, '127.0.0.1', () => console.error(JSON.stringify({ ready: true, port: http.address().port })))
process.on('SIGTERM', () => http.close(() => process.exit(0)))
