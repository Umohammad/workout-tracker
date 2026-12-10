// POST /api/mcp — a remote MCP server (Streamable HTTP, stateless, JSON
// responses) so an AI agent can read the workout log as a TOOL CALL. Unlike
// handing an agent the /progress link, a tool call goes straight from the
// assistant's backend to this function: no browsing tool, no crawler cache, no
// stored copy. Every call reads the synced blob fresh.
//
// Add it as a custom connector (no authentication):
//   Claude:   Settings → Connectors → Add custom connector → https://<host>/api/mcp
//   ChatGPT:  Settings → Apps & Connectors → (Developer mode) → Create → same URL
//
// Two ways in:
//   /api/mcp            the open link. Read-only, and only while the owner
//                       leaves open links on (Settings → AI access).
//   /api/mcp/<token>    a coach link, made in the app, one per assistant. The
//                       token in the URL is the credential, because that is the
//                       one thing every assistant's connector form accepts. A
//                       'plan' coach also gets the tools that queue workouts.
//
// A coach writes PLANS and may add exercises. No tool here writes, edits or
// deletes a logged session: the log stays the phone's, uploaded by PUT
// /api/progress, and this file only ever reads it.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import { exerciseHistoryMarkdown, freshness, reportMarkdown, stamp } from './_lib/agent.js'
import {
  PRIVATE,
  findCoach,
  getPlan,
  listOpenPlans,
  listPastPlans,
  listPendingExercises,
  newId,
  planIdFor,
  publicReadAllowed,
  savePendingExercise,
  savePlan,
  withPending,
} from './_lib/coach.js'
import {
  EXERCISE_TYPES,
  LIMITS,
  MUSCLE_GROUP_NAMES,
  buildItems,
  dateProblem,
  isOpen,
  planMarkdown,
  similarExercises,
  type CoachInfo,
  type PlannedWorkout,
} from './_lib/plans.js'
import { MAX_SESSIONS, MAX_WEEKS, sidesFor } from './_lib/report.js'
import { NO_STORAGE, NOT_SYNCED, NOT_SYNCED_FIX, readStored, type Stored } from './_lib/store.js'
import { MAX_TIMELINE_SESSIONS, workoutTimeline } from './_lib/timeline.js'
import { LEVEL_RULES, levelsMarkdown } from './_lib/levels.js'
import type { Exercise } from '../src/types.js'

const READING =
  "Live access to the owner's personal strength-training log, synced from their workout tracker app. " +
  'Call get_progress_report whenever the user asks about their training, and call it again for every new question: ' +
  'the data changes as they train, so never answer from an earlier result in the conversation. ' +
  'Use get_exercise_history for one lift in depth, get_raw_export for everything. ' +
  'Call get_muscle_levels to see which muscle groups are due or about to lose progress, and weight your advice toward them.'

const INSTRUCTIONS = READING + ' All tools are read-only.'

const COACHING =
  READING +
  ' You are connected as a coach and can also queue future workouts onto the owner\'s phone. ' +
  'Before planning, call get_muscle_levels and weight the plan toward the muscle groups that are due or about to lose progress. ' +
  'Call list_exercises for the exercise ids, then create_planned_workout with a target weight, sets and reps for each exercise; ' +
  'base targets on what the log shows they actually lifted. The workout appears in their app, and they start it there. ' +
  'Use list_planned_workouts to see what is already queued before adding more, update_planned_workout or cancel_planned_workout ' +
  'to change one that has not been started, and add_exercise only for an exercise the library truly lacks. ' +
  'You cannot change or delete anything already logged: history belongs to the owner. ' +
  'Queue a workout when the user asks for one or agrees to one; do not queue workouts unprompted.'

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError } : {}) })

// Reads the blob, or explains why it can't, as tool output the model can relay.
async function withData<T>(tool: string, fn: (stored: Stored) => T): Promise<T | ReturnType<typeof text>> {
  console.log(`mcp tool ${tool}`)
  let stored: Stored | null
  try {
    stored = await readStored()
  } catch (err) {
    console.error('blob read failed', err)
    return text(NO_STORAGE, true)
  }
  if (!stored) return text(`${NOT_SYNCED} ${NOT_SYNCED_FIX}`, true)
  return fn(stored)
}

type ToolResult = ReturnType<typeof text>

// Coach storage sits in the same Blob store as the log; say so plainly if it is down.
async function guarded(tool: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  console.log(`mcp tool ${tool}`)
  try {
    return await fn()
  } catch (err) {
    console.error('coach storage failed', err)
    return text(NO_STORAGE, true)
  }
}

const notSynced = () => text(`${NOT_SYNCED} ${NOT_SYNCED_FIX}`, true)

// The phone's library plus anything a coach added that it has not taken in yet.
async function loadLibrary(): Promise<{ exercises: Exercise[]; onPhone: Set<string>; unit: string } | null> {
  const stored = await readStored()
  if (!stored) return null
  const pending = await listPendingExercises()
  return {
    exercises: withPending(stored.data.exercises, pending),
    onPhone: new Set(stored.data.exercises.map(e => e.id)),
    unit: stored.data.settings?.unit ?? 'lb',
  }
}

const WEIGHT_HELP =
  "Target weight in the owner's unit, read the way the app reads it for that exercise: barbell, EZ bar and landmine = total load " +
  'including the bar; an exercise marked "one side" = the load on ONE side; calisthenics = weight added to bodyweight (0 = bodyweight only).'

const exerciseInput = z.object({
  exercise: z.string().min(1).describe('Exercise id from list_exercises, or its exact name'),
  weight: z.number().min(0).max(LIMITS.weight).optional().describe(WEIGHT_HELP + ' Defaults to 0.'),
  sets: z.number().int().min(1).max(LIMITS.sets).optional().describe("Target sets (rounds, for an interval exercise). Defaults to the exercise's own goal."),
  reps: z.number().int().min(1).max(LIMITS.reps).optional().describe("Target reps per set. Defaults to the exercise's own goal. Ignored for interval exercises."),
  note: z.string().max(LIMITS.itemNoteLength).optional().describe('A short cue shown under this exercise during the workout, e.g. "pause at the bottom"'),
  active_seconds: z.number().int().min(1).max(LIMITS.seconds).optional().describe('Interval exercises only: seconds of work per round'),
  rest_seconds: z.number().int().min(0).max(LIMITS.seconds).optional().describe('Interval exercises only: seconds of rest per round'),
})

function buildServer(origin: string, coach: CoachInfo | null): McpServer {
  const canPlan = coach?.scope === 'plan'
  const server = new McpServer({ name: 'workout-tracker', version: '1.3.0' }, { instructions: canPlan ? COACHING : INSTRUCTIONS })
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }

  server.registerTool(
    'get_progress_report',
    {
      title: 'Get live workout progress report',
      description:
        "The owner's live workout progress report: how to read it, overview, last 28 days vs the 28 before, weekly totals by " +
        'muscle group, per-exercise bests (top weight, estimated 1RM) and the most recent workouts in full. ' +
        'Read fresh on every call; call it again rather than reusing an earlier result.',
      inputSchema: {
        weeks: z.number().int().min(1).max(MAX_WEEKS).optional().describe('Weekly buckets to include (default 12)'),
        sessions: z.number().int().min(1).max(MAX_SESSIONS).optional().describe('Recent workouts to list in full (default 10)'),
      },
      annotations: readOnly,
    },
    async ({ weeks, sessions }) =>
      withData('get_progress_report', s => text(`${stamp(s)}\n\n${reportMarkdown(s, origin, weeks, sessions)}`))
  )

  server.registerTool(
    'get_exercise_history',
    {
      title: 'Get one exercise’s full history',
      description:
        'Every logged set of the exercises whose name contains the given text (case-insensitive), oldest first: date, ' +
        'weight, reps per set, target. Use for "how is my squat going". Lists all exercise names if nothing matches.',
      inputSchema: { exercise: z.string().min(1).describe('Exercise name or part of it, e.g. "squat"') },
      annotations: readOnly,
    },
    async ({ exercise }) =>
      withData('get_exercise_history', s => text(`${stamp(s)}\n\n${exerciseHistoryMarkdown(s.data, exercise)}`))
  )

  server.registerTool(
    'get_raw_export',
    {
      title: 'Get the raw backup',
      description:
        "The complete raw backup as JSON, identical to the app's Export backup: every exercise, saved workout and session ever " +
        'logged, with raw IDs. Large; prefer get_progress_report unless you need everything.',
      inputSchema: {},
      annotations: readOnly,
    },
    async () =>
      withData('get_raw_export', s => text(JSON.stringify({ ...freshness(s), data: s.data })))
  )

  server.registerTool(
    'get_workout_timeline',
    {
      title: 'Get timestamped workout timeline',
      description:
        'JSON timeline of workouts for lining training up against other timestamped data, such as heart rate from a watch. ' +
        'Per workout: activity windows ("bouts": the ONLY spans to join heart rate against, split where the workout was ' +
        'paused 45+ minutes), every logged set in time order (exercise, weight, reps) as epoch ms plus ISO-8601 with the ' +
        'UTC offset in force at that instant, and the raw Start/Finish button taps for reference. A set\'s time is when it was logged, normally the moment it ended. Implausible ' +
        'times are dropped and suspect ones flagged; howToRead in the result explains every field and flag. Workouts ' +
        'logged before set timing existed have a start time only. Newest workout first.',
      inputSchema: {
        date: z.string().optional().describe('One local day, YYYY-MM-DD. Returns workouts started that day or with any set logged that day (local time), so one crossing midnight is found from either day. Takes precedence over from/to'),
        from: z.string().optional().describe('First local day of a range, YYYY-MM-DD, inclusive (start day or any set in range counts). Omit for no lower bound'),
        to: z.string().optional().describe('Last local day of a range, YYYY-MM-DD, inclusive (start day or any set in range counts). Omit for no upper bound'),
        sessions: z.number().int().min(1).max(MAX_TIMELINE_SESSIONS).optional().describe(`Most recent workouts to return when no date or range is given (default 5, max ${MAX_TIMELINE_SESSIONS}). Date ranges return up to ${MAX_TIMELINE_SESSIONS}`),
      },
      annotations: readOnly,
    },
    async ({ date, from, to, sessions }) =>
      withData('get_workout_timeline', s => {
        const t = workoutTimeline(s.data, { now: new Date(), date, from, to, sessions })
        return text(JSON.stringify({ ...freshness(s), ...t }), typeof t.error === 'string')
      })
  )

  // ChatGPT's connectors (and deep research) look for this search/fetch pair.
  server.registerTool(
    'search',
    {
      title: 'Search the workout log',
      description:
        'Search the workout log. Returns the live progress report, plus one result per exercise whose name matches the query. ' +
        'Pass any result id to fetch for its full, live text.',
      inputSchema: { query: z.string().describe('What to look for, e.g. "squat" or "progress"') },
      annotations: readOnly,
    },
    async ({ query }) =>
      withData('search', s => {
        const q = query.trim().toLowerCase()
        const results = [
          { id: 'report', title: 'Workout progress report (live)', url: `${origin}/progress` },
          ...s.data.exercises
            .filter(e => q && (e.name.toLowerCase().includes(q) || q.includes(e.name.toLowerCase())))
            .map(e => ({ id: `exercise:${e.name}`, title: `${e.name} — full history (live)`, url: `${origin}/progress` })),
        ]
        return text(JSON.stringify({ results }))
      })
  )

  server.registerTool(
    'fetch',
    {
      title: 'Fetch a workout log document',
      description: 'Full live text for an id returned by search: "report", or "exercise:<name>".',
      inputSchema: { id: z.string().describe('An id from search') },
      annotations: readOnly,
    },
    async ({ id }) =>
      withData('fetch', s => {
        const isEx = id.startsWith('exercise:')
        const name = isEx ? id.slice('exercise:'.length) : ''
        const body = isEx ? exerciseHistoryMarkdown(s.data, name) : reportMarkdown(s, origin)
        return text(
          JSON.stringify({
            id,
            title: isEx ? `${name} — full history` : 'Workout progress report',
            text: `${stamp(s)}\n\n${body}`,
            url: `${origin}/progress`,
            metadata: freshness(s),
          })
        )
      })
  )

  // ---------- the library and the queue: readable by anyone who can read the log ----------

  server.registerTool(
    'list_exercises',
    {
      title: 'List the exercise library',
      description:
        "Every exercise in the owner's library with its id, equipment type, muscle group, usual goal and how its weight is read. " +
        'Call this before planning a workout: planned workouts refer to exercises by these ids.',
      inputSchema: {},
      annotations: readOnly,
    },
    async () =>
      guarded('list_exercises', async () => {
        const lib = await loadLibrary()
        if (!lib) return notSynced()
        return text(
          JSON.stringify({
            unit: lib.unit,
            exercises: lib.exercises.map(e => ({
              id: e.id,
              name: e.name,
              type: e.type,
              muscleGroup: e.muscleGroup,
              goal: e.goal.kind === 'interval' ? `${e.goal.intervals} rounds, ${e.goal.activeSec}s on / ${e.goal.restSec}s off` : `${e.goal.sets}×${e.goal.reps}`,
              weightIs: e.type === 'calisthenics' ? 'added to bodyweight' : sidesFor(e) === 2 ? 'one side' : 'total',
              ...(lib.onPhone.has(e.id) ? {} : { addedByCoach: 'not on the phone yet; it arrives the next time the app opens' }),
            })),
          })
        )
      })
  )

  server.registerTool(
    'list_planned_workouts',
    {
      title: 'List planned workouts',
      description:
        "The workouts queued for the owner: what is waiting on their phone and what they have started. Each has an id, the date it is meant for, " +
        'its exercises with target weight, sets and reps, and which coach queued it. Pass include_past to also see recent finished, cancelled and dismissed ones.',
      inputSchema: {
        include_past: z.boolean().optional().describe('Also list recently completed, cancelled and dismissed plans (default false)'),
      },
      annotations: readOnly,
    },
    async ({ include_past }) =>
      guarded('list_planned_workouts', async () => {
        const unit = (await readStored())?.data.settings?.unit ?? 'lb'
        const open = await listOpenPlans()
        const past = include_past ? await listPastPlans() : []
        const section = (title: string, plans: PlannedWorkout[], none: string) =>
          `## ${title}\n\n${plans.length ? plans.map(p => planMarkdown(p, unit)).join('\n\n') : none}`
        return text(
          [section('Queued and in progress', open, 'Nothing is queued.'), ...(include_past ? [section('Recent past plans', past, 'None yet.')] : [])].join('\n\n')
        )
      })
  )

  server.registerTool(
    'get_muscle_levels',
    {
      title: 'Get muscle levels and consistency',
      description:
        `Each muscle group's level (built by hard training volume) and consistency bar (drains over ${LEVEL_RULES.barDays} days while the muscle goes untrained, ` +
        'then the muscle starts losing XP), with how the system works, hard sets in the last 7 days against a weekly target, recent strength milestones, ' +
        'which groups are due, which are about to lose progress, and what to prioritise next. Glute work counts as Legs. ' +
        'Times are given as hours or days from now.',
      inputSchema: {},
      annotations: readOnly,
    },
    async () => withData('get_muscle_levels', s => text(`${stamp(s)}\n\n${levelsMarkdown(s.data, Date.now())}`))
  )

  if (!coach || !canPlan) return server

  // ---------- writes: a coach link with the 'plan' scope only ----------
  // Everything below creates or changes a PLAN, or adds an exercise. There is
  // deliberately no tool that takes a session id.

  const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }

  server.registerTool(
    'create_planned_workout',
    {
      title: 'Queue a workout',
      description:
        "Queue a future workout onto the owner's phone: a name, an optional date, and the exercises in order, each with a target weight, sets and reps. " +
        'It shows up in their app under "From your coach"; when they tap Start it becomes a normal session with these targets filled in. ' +
        'Call list_exercises first for the ids. Sending the same workout twice does not create a duplicate. ' +
        WEIGHT_HELP,
      inputSchema: {
        name: z.string().min(1).max(LIMITS.nameLength).describe('What the workout is called on the phone, e.g. "Leg Day — heavy squats"'),
        date: z.string().optional().describe('The day it is meant for, YYYY-MM-DD, today or later. Omit for "next time they train".'),
        notes: z.string().max(LIMITS.notesLength).optional().describe('A message for the whole workout, shown at the top when they start it'),
        exercises: z.array(exerciseInput).min(1).max(LIMITS.items).describe('The exercises, in the order to do them'),
        idempotency_key: z.string().max(100).optional().describe('Optional. Reuse the same key when retrying a call so it cannot queue twice.'),
      },
      annotations: writes,
    },
    async ({ name, date, notes, exercises, idempotency_key }) =>
      guarded('create_planned_workout', async () => {
        const lib = await loadLibrary()
        if (!lib) return notSynced()
        const built = buildItems(lib.exercises, exercises)
        if ('error' in built) return text(built.error, true)
        const problem = date ? dateProblem(date) : null
        if (problem) return text(problem, true)

        const fingerprint = idempotency_key ?? JSON.stringify([name.trim(), date ?? null, notes?.trim() ?? '', built.items])
        let id = planIdFor(coach.id, fingerprint)
        const existing = await getPlan(id)
        if (existing && isOpen(existing)) {
          return text(`This workout is already queued; no duplicate was created.\n\n${planMarkdown(existing, lib.unit)}`)
        }
        // The same workout again after the last one was done or withdrawn is a new plan.
        if (existing) id = planIdFor(coach.id, fingerprint + existing.updatedAt)

        const queued = (await listOpenPlans()).filter(p => p.status === 'planned').length
        if (queued >= LIMITS.queuedPlans) {
          return text(`There are already ${queued} workouts queued and not started. Cancel or wait for some before queueing more.`, true)
        }
        const now = new Date().toISOString()
        const plan: PlannedWorkout = {
          id,
          name: name.trim(),
          date: date ?? null,
          notes: notes?.trim() ?? '',
          items: built.items,
          status: 'planned',
          coachId: coach.id,
          coachName: coach.name,
          createdAt: now,
          updatedAt: now,
        }
        await savePlan(plan)
        console.log(`coach ${coach.name} queued plan ${id} items=${plan.items.length} date=${plan.date ?? '-'}`)
        return text(`Queued. It will be on the owner's phone the next time they open the app.\n\n${planMarkdown(plan, lib.unit)}`)
      })
  )

  server.registerTool(
    'update_planned_workout',
    {
      title: 'Change a queued workout',
      description:
        'Change a planned workout that has not been started: its name, date, notes, or its whole exercise list. ' +
        'Only fields you pass change. Passing exercises replaces the full list. A workout the owner has already started cannot be changed.',
      inputSchema: {
        id: z.string().describe('The plan id from list_planned_workouts or create_planned_workout'),
        name: z.string().min(1).max(LIMITS.nameLength).optional(),
        date: z.string().optional().describe('YYYY-MM-DD, or an empty string to remove the date'),
        notes: z.string().max(LIMITS.notesLength).optional(),
        exercises: z.array(exerciseInput).min(1).max(LIMITS.items).optional().describe('Replaces the whole exercise list'),
      },
      annotations: writes,
    },
    async ({ id, name, date, notes, exercises }) =>
      guarded('update_planned_workout', async () => {
        const lib = await loadLibrary()
        if (!lib) return notSynced()
        const plan = await getPlan(id)
        if (!plan) return text(`No planned workout with id "${id}". Call list_planned_workouts for the ids.`, true)
        if (plan.status !== 'planned') {
          return text(`That workout is ${plan.status}, so it can no longer be changed. Queue a new one instead.\n\n${planMarkdown(plan, lib.unit)}`, true)
        }
        let items = plan.items
        if (exercises) {
          const built = buildItems(lib.exercises, exercises)
          if ('error' in built) return text(built.error, true)
          items = built.items
        }
        const problem = date ? dateProblem(date) : null
        if (problem) return text(problem, true)
        const next: PlannedWorkout = {
          ...plan,
          name: name?.trim() ?? plan.name,
          date: date === undefined ? plan.date : date === '' ? null : date,
          notes: notes === undefined ? plan.notes : notes.trim(),
          items,
          updatedAt: new Date().toISOString(),
          updatedBy: coach.name,
        }
        await savePlan(next)
        console.log(`coach ${coach.name} updated plan ${id}`)
        return text(`Updated.\n\n${planMarkdown(next, lib.unit)}`)
      })
  )

  server.registerTool(
    'cancel_planned_workout',
    {
      title: 'Cancel a queued workout',
      description:
        "Withdraw a planned workout that has not been started, so it leaves the owner's queue. " +
        'This only ever removes a plan. It cannot touch a workout that was started or anything in the logged history.',
      inputSchema: { id: z.string().describe('The plan id from list_planned_workouts') },
      annotations: { ...writes, destructiveHint: true },
    },
    async ({ id }) =>
      guarded('cancel_planned_workout', async () => {
        const unit = (await readStored())?.data.settings?.unit ?? 'lb'
        const plan = await getPlan(id)
        if (!plan) return text(`No planned workout with id "${id}". Call list_planned_workouts for the ids.`, true)
        if (plan.status === 'cancelled') return text(`Already cancelled.\n\n${planMarkdown(plan, unit)}`)
        if (plan.status !== 'planned') {
          return text(`That workout is ${plan.status}; only a workout that has not been started can be cancelled.\n\n${planMarkdown(plan, unit)}`, true)
        }
        const next: PlannedWorkout = { ...plan, status: 'cancelled', updatedAt: new Date().toISOString(), updatedBy: coach.name }
        await savePlan(next)
        console.log(`coach ${coach.name} cancelled plan ${id}`)
        return text(`Cancelled. It is no longer in the owner's queue.\n\n${planMarkdown(next, unit)}`)
      })
  )

  server.registerTool(
    'add_exercise',
    {
      title: 'Add an exercise to the library',
      description:
        "Add a new exercise to the owner's library so it can be used in planned workouts. Only for an exercise the library truly lacks: " +
        'check list_exercises first. If one with the same name exists, that one is returned and nothing is added. ' +
        'This can only add; it cannot rename, change or remove an existing exercise.',
      inputSchema: {
        name: z.string().min(2).max(60).describe('Exercise name as it should appear in the app, e.g. "Bulgarian Split Squat"'),
        type: z.enum(EXERCISE_TYPES).describe('Equipment. It decides how weight is read and which plate calculator shows.'),
        muscle_group: z.enum(MUSCLE_GROUP_NAMES).describe('Primary muscle group. Glute work (hip thrusts, glute bridges) goes under Legs.'),
        sets: z.number().int().min(1).max(LIMITS.sets).optional().describe('Usual sets (default 3)'),
        reps: z.number().int().min(1).max(LIMITS.reps).optional().describe('Usual reps per set (default 10)'),
        per_side: z.boolean().optional().describe('True if the logged weight is ONE side (each dumbbell, single-arm cable or landmine work). Dumbbells default to true.'),
        interval: z
          .object({
            active_seconds: z.number().int().min(1).max(LIMITS.seconds),
            rest_seconds: z.number().int().min(0).max(LIMITS.seconds),
            rounds: z.number().int().min(1).max(LIMITS.sets),
          })
          .optional()
          .describe('Give this instead of sets/reps for a timed exercise, e.g. planks or carries'),
        allow_similar: z.boolean().optional().describe('Set true to add it even though a similarly named exercise exists'),
      },
      annotations: writes,
    },
    async ({ name, type, muscle_group, sets, reps, per_side, interval, allow_similar }) =>
      guarded('add_exercise', async () => {
        const lib = await loadLibrary()
        if (!lib) return notSynced()
        const { same, similar } = similarExercises(lib.exercises, name)
        if (same) return text(`"${same.name}" is already in the library (id ${same.id}). Nothing was added; use that id.`)
        if (similar.length && !allow_similar) {
          return text(
            `Similar exercises already exist: ${similar.map(e => `${e.name} (id ${e.id})`).join(', ')}. ` +
              'Use one of those, or call again with allow_similar: true if this really is a different exercise.',
            true
          )
        }
        const pending = lib.exercises.filter(e => !lib.onPhone.has(e.id)).length
        if (pending >= LIMITS.pendingExercises) {
          return text(`${pending} added exercises are still waiting for the phone to pick them up. Try again after the owner opens the app.`, true)
        }
        const exercise: Exercise = {
          id: newId('c'),
          name: name.trim(),
          type,
          muscleGroup: muscle_group,
          goal: interval
            ? { kind: 'interval', activeSec: interval.active_seconds, restSec: interval.rest_seconds, intervals: interval.rounds }
            : { kind: 'setsreps', sets: sets ?? 3, reps: reps ?? 10 },
          ...(per_side !== undefined && (type === 'dumbbell' || type === 'cable' || type === 'landmine') ? { perSide: per_side } : {}),
        }
        await savePendingExercise({ exercise, coachId: coach.id, coachName: coach.name, createdAt: new Date().toISOString() })
        console.log(`coach ${coach.name} added exercise ${exercise.id} "${exercise.name}"`)
        return text(
          `Added "${exercise.name}" (id ${exercise.id}, ${type}, ${muscle_group}). You can use it in a planned workout now; ` +
            "it appears in the owner's library the next time they open the app."
        )
      })
  )

  return server
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, Mcp-Protocol-Version',
  'Cache-Control': 'no-store',
}

// enableJsonResponse means every reply is a complete JSON body and the SSE
// stream is never used. Requiring text/event-stream in Accept therefore only
// turns away clients that would have worked: the transport answers them
// "Not Acceptable: Client must accept both application/json and
// text/event-stream" before any handler runs. Fill the header in instead.
// Content-Length/-Encoding are dropped because text() already decoded the body.
async function acceptJson(request: Request): Promise<Request> {
  const accept = request.headers.get('accept') ?? ''
  if (accept.includes('application/json') && accept.includes('text/event-stream')) return request
  const headers = new Headers(request.headers)
  headers.set('Accept', 'application/json, text/event-stream')
  headers.delete('Content-Length')
  headers.delete('Content-Encoding')
  return new Request(request.url, { method: request.method, headers, body: await request.text() })
}

// The coach token, from the rewrite's ?coach= or straight from the path in
// case the platform hands the function the original URL.
function tokenOf(url: URL): string | null {
  const q = url.searchParams.get('coach')
  if (q !== null) return q
  const m = /^\/api\/mcp\/([^/]+)\/?$/.exec(url.pathname)
  return m ? decodeURIComponent(m[1]) : null
}

// 403, not 401: a 401 sends a connector looking for an OAuth server that does
// not exist. Nothing the client can do on its own fixes a bad or missing link.
const refuse = (status: number, message: string) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  })

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const ua = request.headers.get('user-agent') ?? '-'
  const token = tokenOf(url)
  let coach: CoachInfo | null = null
  try {
    if (token !== null) {
      coach = await findCoach(token)
      if (!coach) {
        console.log(`mcp ${request.method} refused: unknown coach link ua=${ua}`)
        return refuse(403, 'This coach link is not valid. It may have been revoked. Ask the owner for a new one (app → Settings → AI access → Coaches).')
      }
    } else if (!(await publicReadAllowed())) {
      console.log(`mcp ${request.method} refused: open links are off ua=${ua}`)
      return refuse(403, PRIVATE)
    }
  } catch (err) {
    console.error('coach lookup failed', err)
    return refuse(503, NO_STORAGE)
  }
  // Never the token: only who it belongs to.
  console.log(`mcp ${request.method} as=${coach ? `${coach.name}/${coach.scope}` : 'open'} ua=${ua}`)
  // Stateless: a fresh server per request, so any instance can answer any call.
  const server = buildServer(url.origin, coach)
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  await server.connect(transport)
  const res = await transport.handleRequest(await acceptJson(request))
  const headers = new Headers(res.headers)
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v)
  return new Response(res.body, { status: res.status, headers })
}

// GET and DELETE are the session half of Streamable HTTP, and this server is
// stateless: it holds no session to resume or terminate and never sends a
// server-initiated message, so a notification stream here would stay silent
// forever. The transport opened one anyway — every GET sat with an empty
// stream until Vercel killed the function with "Task timed out after 300
// seconds", and the client saw its transport drop and reconnected in a loop.
// The spec's answer for an endpoint that offers no stream is 405, which tells
// a client once to stay on POST. (ChatGPT never opens the stream, which is
// why only some clients looked unreliable.)
const NO_STREAM = JSON.stringify({
  jsonrpc: '2.0',
  error: { code: -32000, message: 'Method Not Allowed: this server is stateless. Send JSON-RPC requests as POST.' },
  id: null,
})

function methodNotAllowed(request?: Request): Response {
  console.log(`mcp ${request?.method ?? 'GET'} 405 ua=${request?.headers.get('user-agent') ?? '-'}`)
  return new Response(NO_STREAM, {
    status: 405,
    headers: { ...CORS, 'Content-Type': 'application/json', Allow: 'POST, OPTIONS' },
  })
}

export const POST = handle
export const GET = methodNotAllowed
export const DELETE = methodNotAllowed

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: { ...CORS, 'Access-Control-Max-Age': '86400' } })
}
