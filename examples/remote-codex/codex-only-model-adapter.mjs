/** Model-picker routes that send isolated chat turns to the existing remote providers. */
import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { LlmAdapter, LlmError, isAgentLoopRequest, resolveRetryPolicy } from '../../packages/llm/llm/lib/index.js'
import z from '../../vendor/schemastery/lib/index.cjs'

export const inject = ['llm', 'agents', 'agentPresets', 'subagents', 'tools', 'webServer', 'connection', 'commands', 'subprocess']

/** Configure selector labels, exact backend routes, and bounded conversation forwarding. */
export const Config = z.object({
  provider: z.string().required(),
  providerName: z.string().required(),
  presetId: z.string().required(),
  statePath: z.string().required(),
  maxHistoryTurns: z.natural().max(50).required(),
  maxPromptBytes: z.number().step(1).min(1).max(120000).required(),
  catalogPath: z.string(),
  catalogRefreshScript: z.string(),
  models: z.array(z.object({
    id: z.string().required(),
    name: z.string().required(),
    description: z.string().required(),
    backend: z.const('codex-remote').required(),
  })).min(1).required(),
})

const REMOTE_TOOLS = new Set(['subagent_codex_remote'])

function fail(message, code) {
  throw new LlmError(message, code)
}

function messageText(message) {
  if (message.content.some(block => block.type !== 'text')) {
    fail('远端模型入口目前只接受文字；请通过受限项目工具读取文件。', 'REMOTE_MODEL_TEXT_ONLY')
  }
  return message.content.map(block => block.text).join('\n')
}

function isExcludedContext(message) {
  return message.role === 'system' || message.role === 'developer'
    || message.role === 'user' && message.source?.kind !== 'user'
}

/**
 * Forward the latest human message and contiguous same-route text turns only.
 * @param request - logged agent-loop request; system prompts and other model routes are excluded.
 * @param config - configured history and byte limits.
 * @returns a bounded, deterministic remote task and its retained history count.
 */
export function remoteTask(request, config) {
  const messages = request.messages
  const latest = messages.findLastIndex(message => message.role === 'user' && message.source?.kind === 'user')
  if (latest < 0) fail('远端模型入口没有找到用户任务。', 'REMOTE_MODEL_NO_TASK')
  const task = messageText(messages[latest])
  if (!task.trim()) fail('请输入要交给远端的任务。', 'REMOTE_MODEL_NO_TASK')
  const history = []
  let index = latest - 1
  while (index >= 0 && history.length < config.maxHistoryTurns) {
    const answer = messages[index]
    if (isExcludedContext(answer)) { index -= 1; continue }
    if (answer.role !== 'assistant' || answer.source?.provider !== request.provider || answer.source?.model !== request.model || answer.content.some(block => block.type !== 'text')) break
    index -= 1
    while (index >= 0 && isExcludedContext(messages[index])) index -= 1
    const user = messages[index]
    if (user?.role !== 'user' || user.source?.kind !== 'user' || user.content.some(block => block.type !== 'text')) break
    history.unshift({ user: messageText(user), assistant: messageText(answer) })
    index -= 1
  }
  const render = () => history.length === 0 ? task
    : 'Previous text turns with this same remote backend (reference context):\n'
      + JSON.stringify(history) + '\n\nCurrent user task:\n' + task
  let prompt = render()
  while (Buffer.byteLength(prompt) > config.maxPromptBytes && history.length > 0) {
    history.shift()
    prompt = render()
  }
  if (Buffer.byteLength(prompt) > config.maxPromptBytes) fail('本次任务文字超过远端入口上限，请缩短后重试。', 'REMOTE_MODEL_TASK_TOO_LARGE')
  return { prompt, historyTurns: history.length }
}

/** Selector adapter using managed remote activations, with no main-model API call. */
export class RemoteModelAdapter extends LlmAdapter {
  constructor(ctx, config) {
    super()
    this.ctx = ctx
    this.config = config
    this.pending = new Map()
    this.active = true
    this.state = { requests: 0, completed: 0, failed: 0, lastModel: null, lastHistoryTurns: 0 }
    this.retryPolicy = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'remote-models.retry')
  }

  providerInfo(provider) { return { id: provider, name: this.config.providerName } }
  providerRetryPolicy() { return this.retryPolicy }
  async routes() {
    if (!this.config.catalogPath) return this.config.models
    let value
    try { value = JSON.parse(await readFile(this.config.catalogPath, 'utf8')) }
    catch (error) { fail('远端模型目录不可用，请先刷新远端模型列表。', 'REMOTE_MODEL_CATALOG_UNAVAILABLE') }
    if (value.version !== 1 || !Array.isArray(value.models) || value.models.length === 0
      || value.models.some(model => typeof model.id !== 'string' || typeof model.name !== 'string' || !['codex-remote'].includes(model.backend) || typeof model.remoteModel !== 'string'
        || model.reasoningEfforts !== undefined && (!Array.isArray(model.reasoningEfforts) || model.reasoningEfforts.some(effort => typeof effort.id !== 'string' || typeof effort.name !== 'string')))) {
      fail('远端模型目录格式无效，请重新读取远端能力。', 'REMOTE_MODEL_CATALOG_UNAVAILABLE')
    }
    return value.models
  }
  async listModels(provider) {
    return (await this.routes()).map(model => ({ provider, id: model.id, name: model.name, description: model.description, inputModalities: ['text'] }))
  }
  metadata(provider, model) {
    return { provider, id: model.id, name: model.name, inputModalities: ['text'],
      ...model.reasoningEfforts?.length ? { reasoning: { efforts: model.reasoningEfforts,
        ...model.defaultReasoningEffort === undefined ? {} : { defaultEffort: model.defaultReasoningEffort } } } : {},
    }
  }
  async resolveModel(provider, id) {
    const model = (await this.routes()).find(model => model.id === id)
    if (!model || provider !== this.config.provider) fail('未配置此远端模型入口。', 'REMOTE_MODEL_UNKNOWN')
    return this.metadata(provider, model)
  }
  async prepareCall(provider, id) {
    const route = (await this.routes()).find(model => model.id === id)
    if (!route || provider !== this.config.provider) fail('未配置此远端模型入口。', 'REMOTE_MODEL_UNKNOWN')
    return { model: this.metadata(provider, route), stream: request => this.streamRoute(request, route) }
  }

  async *stream(request) {
    const route = (await this.routes()).find(model => model.id === request.model)
    yield* this.streamRoute(request, route)
  }

  async *streamRoute(request, route) {
    if (!route || request.provider !== this.config.provider) fail('未配置此远端模型入口。', 'REMOTE_MODEL_UNKNOWN')
    if (!this.active) fail('远端模型入口已停止，请重试。', 'REMOTE_MODEL_UNLOADED')
    if (request.purpose !== undefined || !isAgentLoopRequest(request)) fail('此入口只处理隔离会话中的用户任务。', 'REMOTE_MODEL_CONVERSATION_ONLY')
    const parent = request.sessionId === undefined ? undefined : this.ctx.agents.get(request.sessionId)
    if (!parent || this.ctx.agentPresets.composedPreset(parent.ctx) !== this.config.presetId) {
      fail('请先选择“远程 Codex 隔离开发”模式，再使用此模型入口。', 'REMOTE_MODEL_PRESET_REQUIRED')
    }
    const tools = this.ctx.tools.schemas(parent).map(tool => tool.name)
    if (tools.length !== REMOTE_TOOLS.size || tools.some(name => !REMOTE_TOOLS.has(name))) {
      fail('隔离会话的本机工具权限检查未通过，远端任务未启动。', 'REMOTE_MODEL_TOOL_POLICY')
    }
    if (request.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '远端任务已取消。' } } }
      return
    }
    const task = remoteTask(request, this.config)
    const controller = new AbortController()
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal
    this.state.requests += 1
    this.state.lastModel = request.model
    this.state.lastRemoteModel = route.remoteModel ?? null
    this.state.lastReasoningEffort = request.reasoningEffort ?? null
    this.state.lastHistoryTurns = task.historyTurns
    const operation = (async () => {
      const activation = await this.ctx.subagents.startActivation({
        provider: route.backend,
        label: route.name,
        request: { parent, prompt: [{ type: 'text', text: task.prompt }],
          ...route.remoteModel ? { agentOptions: { model: route.remoteModel,
            ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort } } } : {},
        },
        signal,
        delivery: 'caller',
      })
      try {
        const result = await activation.result
        if (signal.aborted || result.stopReason === 'cancelled') fail('远端任务已取消。', 'ABORTED')
        if (result.stopReason !== 'completed') {
          const details = result.output.filter(block => block.type === 'text').map(block => block.text).join('\n')
          fail(details || result.diagnostic || '远端任务失败，请检查登录状态和私有通道。', 'REMOTE_MODEL_BACKEND_FAILED')
        }
        const text = result.output.filter(block => block.type === 'text').map(block => block.text).join('\n')
        if (!text.trim()) fail('远端未返回文字结果。', 'REMOTE_MODEL_EMPTY_RESULT')
        return text
      } finally {
        await activation.dispose()
      }
    })()
    this.pending.set(controller, operation)
    try {
      const text = await operation
      this.state.completed += 1
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } catch (error) {
      this.state.failed += 1
      const aborted = signal.aborted || error.code === 'ABORTED'
      yield { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure: {
        code: aborted ? 'ABORTED' : error.code || 'REMOTE_MODEL_BACKEND_FAILED',
        message: aborted ? '远端任务已取消。' : error.message,
      } } }
    } finally {
      this.pending.delete(controller)
    }
  }

  /** Abort all owned activations and await their remote cleanup before unloading. */
  async dispose() {
    this.active = false
    for (const controller of this.pending.keys()) controller.abort()
    await Promise.allSettled([...this.pending.values()])
  }
}

/** Register the two model-picker entries and an authenticated status endpoint. */
export function apply(ctx, config) {
  if (new Set(config.models.map(model => model.id)).size !== config.models.length) throw Error('Remote model ids must be unique.')
  if (!config.statePath.startsWith('/local-remote-')) throw Error('Remote model status path must be private.')
  const adapter = new RemoteModelAdapter(ctx, config)
  const registration = ctx.llm.registerAdapter([config.provider], adapter)
  ctx.effect(() => () => adapter.dispose())
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: config.statePath,
    handler(request, response) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) { response.writeHead(rejection).end(); return }
      if (request.method !== 'GET') { response.writeHead(405).end(); return }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ ...adapter.state, activeRequests: adapter.pending.size, provider: config.provider }))
    },
  }))
  if (config.catalogRefreshScript) ctx.commands.register({
    name: 'remote-models-refresh',
    description: '重新读取远端 Codex 的模型和推理档位',
    async handler(invocation) {
      const child = ctx.subprocess.spawn({ argv: ['/usr/bin/python3', config.catalogRefreshScript],
        cwd: dirname(config.catalogRefreshScript),
        stdio: { stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } }, graceMs: 1000, signal: invocation.signal })
      try {
        const outcome = await child.done
        const value = JSON.parse(child.collected.stdout.readFrom(0).text)
        if (outcome.exitCode !== 0 || !value.ready) return { kind: 'error', text: '远端模型列表刷新失败；现有已读取列表保留。' }
        registration.replace([config.provider])
        return { kind: 'success', text: `远端模型列表已更新，共 ${value.models} 项。` }
      } finally {
        child.terminate()
        if (!await child.waitForExit(AbortSignal.timeout(15000))) throw Error('Remote model discovery did not finish shutting down.')
      }
    },
  })
}
