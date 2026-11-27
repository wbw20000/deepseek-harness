/** Keep the remote-development tool mask aligned with live preset selections. */
export const inject = ['tools', 'agents', 'agentPresets']

/** Apply and release agent-owned restrictions when a blank session changes preset. */
export function apply(ctx) {
  const allowed = ['subagent_codex_remote']
  const restrictions = new Map()
  let active = true

  const release = (agent) => {
    const lift = restrictions.get(agent)
    if (lift === undefined) return
    restrictions.delete(agent)
    lift()
  }
  const sync = (agent) => {
    if (!active) return
    if (ctx.agentPresets.composedPreset(agent.ctx) !== 'remote-codex') {
      release(agent)
      return
    }
    if (restrictions.has(agent)) return
    if (allowed.some(name => agent.ctx.tools.get(name, agent) === undefined)) {
      throw Error('The remote development preset is missing a delegation tool.')
    }
    restrictions.set(agent, agent.ctx.tools.restrict({ allow: allowed }))
  }

  ctx.on('agent/created', ({ agent }) => sync(agent), { global: true })
  ctx.on('agent-preset/selected', (sessionId) => {
    const agent = ctx.agents.get(sessionId)
    if (agent !== undefined) sync(agent)
  }, { global: true })
  ctx.on('agent/disposed', ({ agent }) => release(agent), { global: true })
  ctx.on('agent/pre-step', (request, next) => {
    sync(request.agent)
    return next()
  }, { prepend: true })
  ctx.effect(() => () => {
    active = false
    for (const agent of [...restrictions.keys()]) release(agent)
  })
  for (const agent of ctx.agents.list()) sync(agent)
}
