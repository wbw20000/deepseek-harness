import { describe, expect, it } from 'vitest'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { mostRecentActiveSession } from '../src/client/recent-session.ts'

const sid = (id: string): SessionId => SessionId(id)

/**
 * Update timestamps in ascending order so every expectation reads as a name
 * comparison: `latest` > `middle` > `earliest`, and `shared` ties two rows.
 */
const UPDATED_AT = {
  earliest: 1_000,
  shared: 2_000,
  middle: 3_000,
  latest: 4_000,
} as const

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(id),
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: 0,
    ...overrides,
    retainedBy: overrides.retainedBy ?? {},
  }
}

function state(
  summaries: readonly SessionSummary[],
  extraById: readonly SessionSummary[] = [],
  danglingIds: readonly string[] = [],
): Pick<SessionListState, 'ids' | 'byId'> {
  const rows = [...summaries, ...extraById]
  return {
    ids: [...summaries.map(item => item.id), ...danglingIds.map(sid)],
    byId: Object.fromEntries(rows.map(item => [item.id, item])),
  }
}

describe('mostRecentActiveSession', () => {
  it('returns undefined for an empty list', () => {
    expect(mostRecentActiveSession(state([]))).toBeUndefined()
  })

  it('excludes subagent-origin sessions and sessions with a parent', () => {
    const b = state([
      summary('subagent', { origin: 'subagent', running: true, updatedAt: UPDATED_AT.latest }),
      summary('child', { parentId: sid('parent'), running: true, updatedAt: UPDATED_AT.middle }),
      summary('ordinary', { updatedAt: UPDATED_AT.earliest }),
    ])
    expect(mostRecentActiveSession(b)).toBe(sid('ordinary'))
  })

  it('prefers a running session over a more recently updated idle one', () => {
    const b = state([
      summary('idle-newer', { updatedAt: UPDATED_AT.latest }),
      summary('running-older', { running: true, updatedAt: UPDATED_AT.earliest }),
    ])
    expect(mostRecentActiveSession(b)).toBe(sid('running-older'))
  })

  it('picks the latest updatedAt when nothing is running', () => {
    const b = state([
      summary('older', { updatedAt: UPDATED_AT.earliest }),
      summary('newer', { updatedAt: UPDATED_AT.latest }),
      summary('middle', { updatedAt: UPDATED_AT.middle }),
    ])
    expect(mostRecentActiveSession(b)).toBe(sid('newer'))
  })

  it('breaks an updatedAt tie by list order', () => {
    const b = state([
      summary('first-in-list', { updatedAt: UPDATED_AT.shared }),
      summary('second-in-list', { updatedAt: UPDATED_AT.shared }),
    ])
    expect(mostRecentActiveSession(b)).toBe(sid('first-in-list'))
  })

  it('skips ids without a byId entry and ignores byId rows missing from ids', () => {
    const b = state(
      [summary('listed', { updatedAt: UPDATED_AT.earliest })],
      [summary('unlisted', { running: true, updatedAt: UPDATED_AT.latest })],
      ['dangling'],
    )
    expect(mostRecentActiveSession(b)).toBe(sid('listed'))
  })

  it('excludes an archived latest session and picks the next most recent', () => {
    const b = state([
      summary('archived-latest', { updatedAt: UPDATED_AT.latest }),
      summary('kept', { updatedAt: UPDATED_AT.middle }),
    ])
    expect(mostRecentActiveSession(b, [sid('archived-latest')])).toBe(sid('kept'))
  })

  it('does not count an archived running session and falls back to the rest', () => {
    const b = state([
      summary('archived-running', { running: true, updatedAt: UPDATED_AT.latest }),
      summary('idle-newer', { updatedAt: UPDATED_AT.middle }),
      summary('idle-older', { updatedAt: UPDATED_AT.earliest }),
    ])
    expect(mostRecentActiveSession(b, [sid('archived-running')])).toBe(sid('idle-newer'))
  })

  it('returns undefined when every candidate is archived', () => {
    const b = state([
      summary('one', { updatedAt: UPDATED_AT.latest }),
      summary('two', { updatedAt: UPDATED_AT.middle }),
    ])
    expect(mostRecentActiveSession(b, [sid('one'), sid('two')])).toBeUndefined()
  })

  it('ignores archive exclusion when the argument is omitted', () => {
    const b = state([
      summary('archived', { updatedAt: UPDATED_AT.latest }),
      summary('kept', { updatedAt: UPDATED_AT.earliest }),
    ])
    expect(mostRecentActiveSession(b)).toBe(sid('archived'))
  })
})
