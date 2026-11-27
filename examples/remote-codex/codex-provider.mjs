/** Configured Codex backend using the matching remote transport generation. */
import { apply as installRemoteProvider } from './remote-provider.mjs'
export { inject } from './remote-provider.mjs'
export const name = 'local-remote-codex-provider'
export function apply(ctx, config) { return installRemoteProvider(ctx, config) }
