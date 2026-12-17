export type ExerciseType = 'barbell' | 'ezbar' | 'dumbbell' | 'cable' | 'landmine' | 'calisthenics'

export const EXERCISE_TYPE_LABELS: Record<ExerciseType, string> = {
  barbell: 'Barbell',
  ezbar: 'EZ Bar',
  dumbbell: 'Dumbbell',
  cable: 'Cables',
  landmine: 'Landmine',
  calisthenics: 'Calisthenics',
}

// Glutes is part of Legs: squats, hinges and lunges train both, and a separate
// group only split the same sets in two.
export const MUSCLE_GROUPS = [
  'Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Legs', 'Core', 'Full Body',
] as const
export type MuscleGroup = (typeof MUSCLE_GROUPS)[number]

// Groups that were merged into another, as stored in older data.
const MERGED_GROUPS: Record<string, MuscleGroup> = { Glutes: 'Legs' }

// A stored group as it reads today: a merged one becomes the group it joined.
export function currentMuscleGroup<T>(g: T): T | MuscleGroup {
  return typeof g === 'string' && Object.prototype.hasOwnProperty.call(MERGED_GROUPS, g) ? MERGED_GROUPS[g] : g
}

// Data from before a merge (local storage, a backup, the server's copy) with
// its exercises moved to the group they belong to now. Returns the same object
// when nothing needed moving.
export function withCurrentGroups<D extends { exercises: Exercise[] }>(data: D): D {
  if (!Array.isArray(data.exercises) || !data.exercises.some(e => e && currentMuscleGroup(e.muscleGroup) !== e.muscleGroup)) return data
  return { ...data, exercises: data.exercises.map(e => (e && currentMuscleGroup(e.muscleGroup) !== e.muscleGroup ? { ...e, muscleGroup: currentMuscleGroup(e.muscleGroup) as MuscleGroup } : e)) }
}

// One colour per group so a muscle reads the same in every chart and legend.
export const MUSCLE_COLORS: Record<MuscleGroup, string> = {
  Chest: '#ef4444',
  Back: '#3b82f6',
  Shoulders: '#f59e0b',
  Biceps: '#a855f7',
  Triceps: '#ec4899',
  Legs: '#4ade80',
  Core: '#eab308',
  'Full Body': '#94a3b8',
}

export interface SetsRepsGoal {
  kind: 'setsreps'
  sets: number
  reps: number
}

export interface IntervalGoal {
  kind: 'interval'
  activeSec: number
  restSec: number
  intervals: number
}

export type Goal = SetsRepsGoal | IntervalGoal

export interface Exercise {
  id: string
  name: string
  type: ExerciseType
  muscleGroup: MuscleGroup
  goal: Goal
  pinned?: boolean
  // True when the logged weight is one limb's load rather than the total: a
  // 30 lb dumbbell in each hand, or a single-arm cable set you repeat on the
  // other side. Either way the body moves twice the number you typed, so
  // volume counts it double. Undefined falls back to the type's default, which
  // keeps history logged before this existed counting correctly.
  perSide?: boolean
}

// Dumbbell work is two-handed unless you say otherwise; cable and machine work
// is two-armed unless you say otherwise.
export const PER_SIDE_DEFAULT: Record<ExerciseType, boolean> = {
  barbell: false,
  ezbar: false,
  dumbbell: true,
  cable: false,
  // A landmine can be driven with both hands on the sleeve or one arm at a
  // time, and neither is the obvious majority — so default to the number as
  // logged and let the Arms toggle say otherwise.
  landmine: false,
  calisthenics: false,
}

// Only the types where the distinction is real get the choice. A barbell's
// weight is always the total, and calisthenics logs added weight.
export function supportsPerSide(t: ExerciseType): boolean {
  return t === 'dumbbell' || t === 'cable' || t === 'landmine'
}

// The same per-side question, asked in the language of the implement: a
// landmine is single- or dual-arm, a dumbbell or cable stack is logged per
// side or in total.
export interface PerSideChoice {
  label: string
  on: string
  off: string
}

export function perSideChoice(t: ExerciseType): PerSideChoice {
  return t === 'landmine'
    ? { label: 'Arms', on: 'Single arm', off: 'Dual arm' }
    : { label: 'Weight you log is', on: 'Per side', off: 'Total' }
}

// How a per-side exercise reads in a list.
export function perSideNote(ex: Pick<Exercise, 'type' | 'perSide'> | undefined): string {
  if (!isPerSide(ex)) return ''
  return ex?.type === 'landmine' ? ' · single arm' : ' · per side'
}

export function isPerSide(ex: Pick<Exercise, 'type' | 'perSide'> | undefined): boolean {
  if (!ex) return false
  return ex.perSide ?? PER_SIDE_DEFAULT[ex.type]
}

// How many times over the logged load actually gets moved: 2 for per-side work.
export function sidesFor(ex: Pick<Exercise, 'type' | 'perSide'> | undefined): 1 | 2 {
  return isPerSide(ex) ? 2 : 1
}

export interface Workout {
  id: string
  name: string
  exerciseIds: string[]
  pinned?: boolean
}

// A logged exercise inside one workout session. Goal fields are snapshotted so
// editing the exercise template later doesn't rewrite history.
export interface SessionEntry {
  exerciseId: string
  goalKind: 'setsreps' | 'interval'
  weight: number
  targetSets: number
  targetReps: number
  // One slot per set; null = not attempted yet. May grow beyond targetSets (extra sets).
  reps: (number | null)[]
  // When each set was logged, epoch ms, one slot per slot in `reps` (null = not
  // logged, or logged with no clock: an edit to a finished workout, or history
  // from before set timing existed). Written only by logRep in sessions.ts.
  setTimes?: (number | null)[]
  intervalSpec?: { activeSec: number; restSec: number; intervals: number }
  // Weight changes after the main sets, in order: each is a different weight
  // with its own circles. One lighter than the row before it is a drop set; a
  // heavier or equal one is just more sets (added weight, or a split set). The
  // name is kept from when they could only go down. Absent on entries logged
  // before they existed.
  drops?: DropSet[]
  // The coach's cue for this exercise, when the session came from a planned workout.
  coachNote?: string
}

export interface DropSet {
  weight: number
  reps: (number | null)[]
  // Same as SessionEntry.setTimes, for this drop's circles.
  setTimes?: (number | null)[]
}

export interface Session {
  id: string
  workoutId: string
  workoutName: string
  date: string // YYYY-MM-DD
  startedAt: number // epoch ms: when Start was tapped
  // Epoch ms when Finish was tapped. Absent on unfinished sessions and on
  // history from before this existed. It is the raw tap: readers decide whether
  // to trust it (see api/_lib/timeline.ts).
  endedAt?: number
  // The phone's clock when the session started: IANA zone ("America/Chicago")
  // and minutes east of UTC. Epoch times need neither; these let a reader show
  // local time, and their presence marks a session logged with real clocks.
  tz?: string
  utcOffsetMin?: number
  finished: boolean
  entries: SessionEntry[]
  notes: string
  // Set when the session was started from a workout a coach queued: which plan,
  // who queued it, and their message for the whole workout.
  planId?: string
  coachName?: string
  coachNote?: string
}

export interface PlateInv {
  weight: number
  pairs: number
}

export interface Settings {
  barWeight: number
  ezBarWeight: number
  plates: PlateInv[]
  weightStep: number
  defaultTimerSec: number
  unit: 'lb' | 'kg'
}

export interface AppData {
  exercises: Exercise[]
  workouts: Workout[]
  sessions: Session[]
  settings: Settings
}

export function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}

export function todayStr(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Stable sort with pinned items first
export function pinnedFirst<T extends { pinned?: boolean }>(items: T[]): T[] {
  return [...items].sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false))
}

export function goalLabel(g: Goal): string {
  if (g.kind === 'setsreps') return `${g.sets}×${g.reps}`
  return `${g.intervals} rounds · ${g.activeSec}s on / ${g.restSec}s off`
}
