// PLACEHOLDER: the timing feature replaces this file. Only the names and the
// shape of the arguments are fixed, because api/mcp.ts already calls them.
import type { AppData } from '../../src/types.js'

export const MAX_TIMELINE_SESSIONS = 50

export interface TimelineOptions {
  now: Date
  date?: string
  from?: string
  to?: string
  sessions?: number
}

export function workoutTimeline(_data: AppData, _opts: TimelineOptions): Record<string, unknown> {
  return { sessions: [] }
}
