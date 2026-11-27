/** Human slash command for verifying a remote backend without a main-model call. */
export const inject = ['commands', 'subagents']

/** Register one explicit, project-scoped remote development command. */
export function apply(ctx, config) {
  const active = new Set()
  ctx.effect(() => async () => { await Promise.allSettled([...active]) })
  ctx.commands.register({
    name: config.commandName,
    description: config.description,
    input: { hint: '输入远程开发任务或连接验收要求' },
    handler(invocation) {
      const task = invocation.rawInput.trim()
      if (!task) return { kind: 'error', text: '请在命令后输入要交给远端的任务。' }
      const operation = (async () => {
        const activation = await ctx.subagents.startActivation({
          provider: config.providerName,
          label: config.commandName,
          request: { parent: invocation.agent, prompt: [{ type: 'text', text: task }] },
          signal: invocation.signal,
          delivery: 'caller',
        })
        try {
          const result = await activation.result
          const content = result.output.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
          return { kind: result.stopReason === 'completed' ? 'success' : 'error', text: content || result.diagnostic || '远程任务未返回内容。' }
        } finally { await activation.dispose() }
      })()
      active.add(operation)
      const retire = () => { active.delete(operation) }
      void operation.then(retire, retire)
      return operation
    },
  })
}
