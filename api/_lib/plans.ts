// Planned workouts: what a coach (an AI assistant holding a coach link) may
// write. Pure types and rules, shared by the MCP server, the phone endpoint
// (api/coach.ts) and the app itself, so all three agree on what a plan is.
//
// The ownership rule the whole feature rests on: the phone is the only writer
// of the workout log (sessions). A coach writes PLANS, which live in their own
// storage and only become a session when the owner taps Start on the phone.
// Nothing in here, or in anything that imports it, can touch a logged session.
import type { Exercise, ExerciseType, MuscleGroup } from '../../src/types.js'
import { sidesFor } from './report.js'

// 'read' sees the log and the queue; 'plan' can also queue workouts and add
// exercises to the library.
export type CoachScope = 'read' | 'plan'

export interface CoachInfo {
  id: string
  name: string
  scope: CoachScope
  createdAt: string
}

// planned   queued, waiting on the phone
// started   the owner tapped Start; `sessionId` is the session it became
// done      that session was finished
// cancelled withdrawn by a coach before it was started
// dismissed removed from the queue by the owner
export type PlanStatus = 'planned' | 'started' | 'done' | 'cancelled' | 'dismissed'

export const isOpen = (p: Pick<PlannedWorkout, 'status'>) => p.status === 'planned' || p.status === 'started'

export interface PlanItem {
  exerciseId: string
  // A snapshot of the exercise, so the phone can show the plan, and recreate
  // the exercise if it has since been deleted from the library.
  name: string
  type: ExerciseType
  muscleGroup: MuscleGroup
  perSide?: boolean
  goalKind: 'setsreps' | 'interval'
  weight: number
  sets: number
  reps: number
  intervalSpec?: { activeSec: number; restSec: number; intervals: number }
  note?: string
}

export interface PlannedWorkout {
  id: string
  name: string
  // YYYY-MM-DD the coach means it for, or null for "whenever you next train".
  date: string | null
  notes: string
  items: PlanItem[]
  status: PlanStatus
  coachId: string
  coachName: string
  createdAt: string
  updatedAt: string
  updatedBy?: string
  sessionId?: string
}

// An exercise a coach added, waiting for the phone to take it into the library.
export interface PendingExercise {
  exercise: Exercise
  coachId: string
  coachName: string
  createdAt: string
}

// What the phone gets from GET /api/coach.
export interface CoachInbox {
  plans: PlannedWorkout[]
  exercises: PendingExercise[]
  coaches: CoachInfo[]
  publicRead: boolean
}

// Keyed records so the compiler complains here when a type or group is added.
const TYPE_SET: Record<ExerciseType, true> = {
  barbell: true,
  ezbar: true,
  dumbbell: true,
  cable: true,
  landmine: true,
  calisthenics: true,
}
const GROUP_SET: Record<MuscleGroup, true> = {
  Chest: true,
  Back: true,
  Shoulders: true,
  Biceps: true,
  Triceps: true,
  Legs: true,
  Glutes: true,
  Core: true,
  'Full Body': true,
}
export const EXERCISE_TYPES = Object.keys(TYPE_SET) as [ExerciseType, ...ExerciseType[]]
export const MUSCLE_GROUP_NAMES = Object.keys(GROUP_SET) as [MuscleGroup, ...MuscleGroup[]]

export const LIMITS = {
  nameLength: 80,
  notesLength: 1000,
  itemNoteLength: 300,
  items: 25,
  sets: 20,
  reps: 200,
  weight: 2000,
  seconds: 3600,
  // Queued and not yet started. A coach that loops can't bury the phone.
  queuedPlans: 40,
  pendingExercises: 40,
  daysAhead: 366,
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '')

export type Resolved = { exercise: Exercise } | { error: string }

// A coach may name an exercise by id or by name. An id or an exact name always
// wins; otherwise the text must pick out exactly one exercise.
export function resolveExercise(library: Exercise[], query: string): Resolved {
  const q = query.trim()
  if (!q) return { error: 'An exercise is missing its name or id.' }
  const byId = library.find(e => e.id === q)
  if (byId) return { exercise: byId }
  const n = norm(q)
  const exact = library.filter(e => norm(e.name) === n)
  if (exact.length === 1) return { exercise: exact[0] }
  const partial = exact.length ? exact : library.filter(e => n && norm(e.name).includes(n))
  if (partial.length === 1) return { exercise: partial[0] }
  if (partial.length > 1) {
    return {
      error: `"${q}" matches more than one exercise: ${partial.map(e => `${e.name} (id ${e.id})`).join(', ')}. Use the id.`,
    }
  }
  return {
    error:
      `No exercise called "${q}" in the library. Call list_exercises for the names and ids, ` +
      'or add_exercise first if it is genuinely new.',
  }
}

// Same name, or one name inside the other: "Squat" vs "Back Squat".
export function similarExercises(library: Exercise[], name: string): { same: Exercise | null; similar: Exercise[] } {
  const n = norm(name)
  const same = library.find(e => norm(e.name) === n) ?? null
  const similar = same ? [] : library.filter(e => n.length >= 3 && (norm(e.name).includes(n) || n.includes(norm(e.name))))
  return { same, similar }
}

export interface ItemInput {
  exercise: string
  weight?: number
  sets?: number
  reps?: number
  note?: string
  active_seconds?: number
  rest_seconds?: number
}

const whole = (v: number | undefined, def: number) => (v === undefined ? def : v)
const inRange = (v: number, min: number, max: number) => Number.isFinite(v) && v >= min && v <= max

// Turns what the coach sent into plan items, or says exactly what is wrong so
// the model can fix its call. Anything left out falls back to the exercise's
// own goal, the way the app does when you add it to a workout by hand.
export function buildItems(library: Exercise[], inputs: ItemInput[]): { items: PlanItem[] } | { error: string } {
  if (!inputs.length) return { error: 'A planned workout needs at least one exercise.' }
  if (inputs.length > LIMITS.items) return { error: `At most ${LIMITS.items} exercises in one workout.` }
  const items: PlanItem[] = []
  for (const [i, input] of inputs.entries()) {
    const found = resolveExercise(library, input.exercise ?? '')
    if ('error' in found) return { error: `Exercise ${i + 1}: ${found.error}` }
    const ex = found.exercise
    const where = `Exercise ${i + 1} (${ex.name})`
    const weight = input.weight ?? 0
    if (!inRange(weight, 0, LIMITS.weight)) return { error: `${where}: weight must be between 0 and ${LIMITS.weight}.` }
    const note = input.note?.trim()
    if (note && note.length > LIMITS.itemNoteLength) return { error: `${where}: note is longer than ${LIMITS.itemNoteLength} characters.` }
    const base = {
      exerciseId: ex.id,
      name: ex.name,
      type: ex.type,
      muscleGroup: ex.muscleGroup,
      ...(ex.perSide === undefined ? {} : { perSide: ex.perSide }),
      weight,
      ...(note ? { note } : {}),
    }
    if (ex.goal.kind === 'interval') {
      const intervals = whole(input.sets, ex.goal.intervals)
      const activeSec = whole(input.active_seconds, ex.goal.activeSec)
      const restSec = whole(input.rest_seconds, ex.goal.restSec)
      if (!Number.isInteger(intervals) || !inRange(intervals, 1, LIMITS.sets)) return { error: `${where}: rounds (sets) must be a whole number from 1 to ${LIMITS.sets}.` }
      if (!inRange(activeSec, 1, LIMITS.seconds) || !inRange(restSec, 0, LIMITS.seconds)) return { error: `${where}: interval seconds are out of range.` }
      items.push({ ...base, goalKind: 'interval', sets: intervals, reps: 1, intervalSpec: { activeSec, restSec, intervals } })
      continue
    }
    const sets = whole(input.sets, ex.goal.sets)
    const reps = whole(input.reps, ex.goal.reps)
    if (!Number.isInteger(sets) || !inRange(sets, 1, LIMITS.sets)) return { error: `${where}: sets must be a whole number from 1 to ${LIMITS.sets}.` }
    if (!Number.isInteger(reps) || !inRange(reps, 1, LIMITS.reps)) return { error: `${where}: reps must be a whole number from 1 to ${LIMITS.reps}.` }
    items.push({ ...base, goalKind: 'setsreps', sets, reps })
  }
  return { items }
}

// A plan is for today or later. "Today" is taken a day wide, because the
// server runs on UTC and the owner's evening can be the server's tomorrow.
export function dateProblem(date: string, now = new Date()): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'date must be YYYY-MM-DD.'
  const t = Date.parse(date + 'T12:00:00Z')
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== date) return `${date} is not a real date.`
  const day = 24 * 3600 * 1000
  if (t < now.getTime() - 1.5 * day) return `${date} is in the past. A planned workout is for today or later.`
  if (t > now.getTime() + LIMITS.daysAhead * day) return `${date} is more than a year away.`
  return null
}

// "180 lb × 3×5", "bodyweight × 3×10", "25 lb/side × 3×12", "3 × 60s on / 60s off".
export function itemTarget(item: PlanItem, unit: string): string {
  const side = sidesFor(item) === 2
  const load = item.weight > 0 ? `${item.weight} ${unit}${side ? '/side' : ''}` : item.type === 'calisthenics' ? 'bodyweight' : ''
  const work =
    item.goalKind === 'interval' && item.intervalSpec
      ? `${item.intervalSpec.intervals} × ${item.intervalSpec.activeSec}s on / ${item.intervalSpec.restSec}s off`
      : `${item.sets}×${item.reps}`
  return load ? `${load} ${item.goalKind === 'interval' ? '·' : '×'} ${work}` : work
}

// How a plan reads back to the model that queued it (and so to the user).
export function planMarkdown(p: PlannedWorkout, unit: string): string {
  const state =
    p.status === 'planned' ? 'queued, not started yet'
    : p.status === 'started' ? 'started on the phone'
    : p.status === 'done' ? 'completed'
    : p.status === 'cancelled' ? 'cancelled'
    : 'dismissed by the owner'
  return [
    `### ${p.name} (id ${p.id})`,
    `${p.date ? `For ${p.date}` : 'No date: next time they train'} · ${state} · queued by ${p.coachName}`,
    ...(p.notes ? [`Notes: ${p.notes}`] : []),
    ...p.items.map(i => `- ${i.name}: ${itemTarget(i, unit)}${i.note ? ` (${i.note})` : ''}`),
  ].join('\n')
}
