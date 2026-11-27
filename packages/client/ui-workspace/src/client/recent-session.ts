/**
 * Phone-open startup selection over Session summaries: a phone entering the
 * app should land on the Session the Host is actually working on, so it picks
 * the most recently active ordinary Session instead of this browser's saved
 * selection.
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'

/**
 * Resolve the Session a remote client should open at startup, preferring Host
 * activity over this browser's saved selection.
 *
 * Candidate rows are the Host-list ids (`ids`); ids without a summary row are
 * skipped, and summary rows outside `ids` never qualify. Subagent Sessions
 * (`origin: 'subagent'` or a set `parentId`) and archived Sessions (ids in
 * `archivedSessionIds`) are excluded because they are not user-facing work.
 * When any candidate is running, only running candidates compete; otherwise
 * all candidates do. The winner is the largest `updatedAt`, ties breaking
 * toward the earlier `ids` position.
 * @param state - ready Session list projection.
 * @param archivedSessionIds - archived Session ids excluded like subagent rows.
 * @returns the chosen Session id, or undefined when no ordinary Session qualifies.
 */
export function mostRecentActiveSession(
  state: Pick<SessionListState, 'ids' | 'byId'>,
  archivedSessionIds: readonly SessionId[] = [],
): SessionId | undefined {
  const archived = new Set(archivedSessionIds)
  const candidates: SessionSummary[] = []
  for (const id of state.ids) {
    const summary = state.byId[id]
    if (summary === undefined) continue
    if (archived.has(summary.id)) continue
    if (summary.origin === 'subagent' || summary.parentId !== undefined) continue
    candidates.push(summary)
  }
  const running = candidates.filter(summary => summary.running)
  let selected: SessionSummary | undefined
  for (const summary of running.length > 0 ? running : candidates) {
    if (selected === undefined || summary.updatedAt > selected.updatedAt) selected = summary
  }
  return selected?.id
}
