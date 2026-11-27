/** Delegate the existing Claude Code subagent to the remote isolated worker. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const name = 'local-remote-claude-provider'
export const inject = ['subagents', 'subprocess', 'webServer', 'connection', 'tools']

/** Register the remote transport; local Claude execution has no fallback path. */
export function apply(ctx, config) {
  if (typeof config?.runtimeDirectory !== 'string' || !config.runtimeDirectory.startsWith('/')) throw Error('remote-claude: runtimeDirectory must be absolute')
  if (!['claude', 'codex'].includes(config.backend) || typeof config.providerName !== 'string' || !config.statePath?.startsWith('/local-remote-')) throw Error('Remote provider configuration is incomplete.')
  const label = config.backend === 'codex' ? 'Codex' : 'Claude'
  const active = new Set()
  const state = { provider: config.providerName, execution: 'remote-isolated', filesystem: 'restricted-devspace', runsStarted: 0, lastStopReason: null, lastErrorCode: null }
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: config.statePath,
    handler: (request, response) => {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) { response.writeHead(rejection).end(); return }
      if (request.method !== 'GET') { response.writeHead(405).end(); return }
      let gateway
      try { gateway = JSON.parse(readFileSync(config.runtimeDirectory + '/status.json', 'utf8')) }
      catch { gateway = { files_ready: false, tunnel_ready: false } }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ...state, gateway, activeRuns: active.size }))
    },
  }))
  const provider = {
    name: config.providerName,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false, toolFilter: false, persona: false },
    inheritsParentContext: false,
    async start(request) {
      if (request.signal.aborted) throw Error('Remote Claude task was cancelled before startup.')
      if (active.size > 0) throw Error('Remote Claude is handling another task; retry when it completes.')
      const parentTools = ctx.tools.schemas(request.parent).map((tool) => tool.name)
      state.parentToolNames = parentTools
      if (parentTools.some((name) => !['subagent_claude_code', 'subagent_codex_remote'].includes(name))) throw Error('请在“远程 Claude / Codex 隔离开发”模式的新会话中调用远端；当前主智能体仍有本机工具权限。')
      const cwd = request.cwd ?? request.parent.session.header.cwd
      if (!cwd || request.prompt.some((block) => block.type !== 'text')) throw Error('Remote Claude requires a project workspace and a text task.')
      const prompt = request.prompt.map((block) => block.text).join('\n')
      state.runsStarted += 1
      state.lastRequestedModel = request.agentOptions?.model ?? null
      state.lastRequestedReasoningEffort = request.agentOptions?.reasoningEffort ?? null
      const child = ctx.subprocess.spawn({
        argv: ['/usr/bin/python3', config.runtimeDirectory + '/dispatch.py'],
        cwd: config.runtimeDirectory,
        stdio: { stdin: { data: JSON.stringify({ cwd, prompt, backend: config.backend,
          ...request.agentOptions?.model === undefined ? {} : { model: request.agentOptions.model },
          ...request.agentOptions?.reasoningEffort === undefined ? {} : { reasoning_effort: request.agentOptions.reasoningEffort },
        }) }, stdout: { maxBytes: 2097152 }, stderr: { maxBytes: 8192 } },
        graceMs: 1000,
        signal: request.signal,
      })
      active.add(child)
      const release = async () => {
        child.terminate()
        await child.done.catch(() => {})
        if (!await child.waitForExit(AbortSignal.timeout(15000))) throw Error('Remote Claude transport did not finish shutting down.')
        active.delete(child)
      }
      const result = child.done.then((outcome) => {
        if (request.signal.aborted) return { output: [], stopReason: 'cancelled' }
        const captured = child.collected.stdout.readFrom(0)
        if (captured.lossy) return { output: [], stopReason: 'error', diagnostic: 'Remote Claude result exceeded the capture limit.' }
        let value
        try { value = JSON.parse(captured.text) }
        catch { return { output: [], stopReason: 'error', diagnostic: 'Remote Claude transport did not return a valid result.' } }
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return { output: [], stopReason: 'error', diagnostic: 'Remote Claude returned an invalid result object.' }
        const output = typeof value.result === 'string' && value.result ? [{ type: 'text', text: value.result }] : []
        const failed = value.is_error || value.transport_timed_out || outcome.exitCode !== 0
        state.lastStopReason = failed ? 'error' : 'completed'
        state.lastErrorCode = value.error_code ?? null
        return {
          output, stopReason: failed ? 'error' : 'completed',
          ...failed ? { diagnostic: value.error_code === 'LOGIN_REQUIRED' ? `Remote ${label} login is required. Open its isolation launcher in the server desktop.` : `The remote ${label} task failed; no local fallback was used.` } : {},
        }
      }, () => ({ output: [], stopReason: request.signal.aborted ? 'cancelled' : 'error', diagnostic: 'Remote Claude transport failed.' }))
      return { id: randomUUID(), result, dispose: release }
    },
  }
  ctx.subagents.registerProvider(provider)
  ctx.effect(() => async () => {
    const children = [...active]
    for (const child of children) child.terminate()
    await Promise.all(children.map(async (child) => {
      await child.done.catch(() => {})
      if (!await child.waitForExit(AbortSignal.timeout(15000))) throw Error('Remote Claude transport remained active during unload.')
      active.delete(child)
    }))
  })
}
