/** Keep model calls in the remote-development preset on explicitly approved routes. */
import z from '../../vendor/schemastery/lib/index.cjs'

/** Validate route choices and reload the guard when an ordinary option changes. */
export const Config = z.object({
  presetId: z.string().required(),
  allowedProviders: z.array(z.string()).min(1).required(),
  statePath: z.string().required(),
  selfTestCommand: z.string().required(),
})

export const inject = ['llm', 'sessions', 'agentPresets', 'commands', 'connection', 'webServer']
const PROBE_PROVIDER = '__remote_privacy_probe__'
const BLOCK_CODE = 'REMOTE_PRIVACY_PROVIDER_BLOCKED'

/** Guard conversation and auxiliary calls carrying the private session identity. */
export function apply(ctx, config) {
  if (typeof config?.presetId !== 'string' || !config.presetId || !Array.isArray(config.allowedProviders) || config.allowedProviders.length === 0 || config.allowedProviders.some(value => typeof value !== 'string' || !value) || typeof config.statePath !== 'string' || !config.statePath.startsWith('/local-remote-') || typeof config.selfTestCommand !== 'string' || !config.selfTestCommand) throw Error('Remote model privacy configuration is incomplete.')
  const allowed = new Set(config.allowedProviders)
  if (allowed.has(PROBE_PROVIDER)) throw Error('The privacy probe cannot be an approved provider.')
  const state = { presetId: config.presetId, allowedProviders: [...allowed], blockedRequests: 0, admittedRequests: 0, lastBlockedProvider: null }
  ctx.on('llm/stream', (request, next) => {
    const session = request.sessionId === undefined ? undefined : ctx.sessions.get(request.sessionId)
    if (session === undefined || ctx.agentPresets.presetForSession(session) !== config.presetId) return next()
    if (allowed.has(request.provider)) { state.admittedRequests += 1; return next() }
    state.blockedRequests += 1
    state.lastBlockedProvider = request.provider
    return (async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: BLOCK_CODE, message: '隔离开发模式禁止此模型出口；请选择已批准的本地或公司模型，并通过远程委派工具使用 Claude / Codex。' } } }
    })()
  }, { prepend: true, global: true })
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: config.statePath,
    handler(request, response) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) { response.writeHead(rejection).end(); return }
      if (request.method !== 'GET') { response.writeHead(405).end(); return }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify(state))
    },
  }))
  ctx.commands.register({
    name: config.selfTestCommand,
    description: '检查隔离模式是否拦截未批准模型出口，不发送网络请求',
    async handler(invocation) {
      if (ctx.agentPresets.presetForSession(invocation.agent.session) !== config.presetId) return { kind: 'error', text: '请在远程隔离开发会话中运行此检查。' }
      const chunks = []
      for await (const chunk of ctx.llm.stream({ provider: PROBE_PROVIDER, model: 'no-network-fixture', messages: [], sessionId: invocation.agent.session.id, signal: invocation.signal })) chunks.push(chunk)
      const blocked = chunks.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'error' && chunk.reason.failure?.code === BLOCK_CODE)
      return { kind: blocked ? 'success' : 'error', text: blocked ? '未批准的模型出口已在请求发出前被拦截。' : '模型出口检查未通过。' }
    },
  })
}
