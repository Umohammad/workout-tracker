# Workout Tracker

A personal strength-training PWA. Local-first: **all data lives in your browser's localStorage** — no account, no shared database. The only server piece is optional: [AI access](#ai-access-let-chatgpt-gemini-or-claude-read-your-progress) uploads a copy of your log so assistants can read it from a link. Live at https://workout-tracker-livid-five.vercel.app

- Saved Workouts (templates) + freeform sessions (add exercises as you go). **Start Workout** in the header starts an empty one; leave its name blank and it is named after the muscles you worked ("Chest - Shoulders - Triceps")
- **Muscle Levels** on the home screen: each muscle group has a level that grows with hard training volume and a consistency bar that drains over a week without training. See [Muscle Levels](#muscle-levels)
- **Interval auto timer**: on a timed exercise, **Auto timer** counts 5 seconds to get set, then runs work and rest for the exercise's own seconds with sound cues, ticking a round as each work interval ends. Stop keeps the finished rounds and drops the one in progress
- **Timestamps**: every set records when it was logged and every workout when it started and finished, with the time zone, so an assistant can line training up against heart-rate data
- Bottom tabs: Train, Library (exercises), History, Progress, Settings. The phone's back gesture steps back one screen at a time; from any tab it returns to Train, and from Train it leaves the app
- Merge duplicate exercises: in an exercise's editor, "Merge into another exercise" moves all of its logged sets and saved-workout slots to the one you keep, then removes it from the library
- The **Add Exercise** picker is split by muscle group; groups already in the current workout move to the top, the most recently added first
- Rep circles: tap = log target reps, tap again = −1, long-press = +1, `＋` adds an extra set
- **Weight changes (drop, added-weight and split sets)**: `⇅ weight` (next to `＋`) continues the row of circles at a different weight, set in a small card above the circles (with that weight's plates). A new change starts at the weight before it (or last time's weight there), so ＋ / − on the card goes heavier or lighter. Each card is headed by the change (↑ +20, ↓ −30, = same), and the divider before its circles is green for heavier, yellow for a drop, grey for the same weight. `＋` at the end adds another set at the newest weight. They count toward volume at their own weight
- Per-side loading: dumbbells count double toward volume by default, and cable/machine exercises get a **Per side / Total** switch — 10 reps of a 30 lb dumbbell in each hand is 600 lb moved, not 300
- Landmine exercises, with a **Single arm / Dual arm** toggle; single-arm work counts double toward volume the same way
- Plate calculator based on the plates you actually own: split across both sleeves for barbell and EZ bar, all on one side for landmine (the sleeve) and plate-loaded cables (the loading pin)
- Rest timer with beep/vibration/notification on **every** expiry, survives reloads, and stops when you choose to stop training (Finish, Save & continue later, Discard, or the workout's ‹ button). Peeking at another tab, or the phone's back swipe, leaves it running
- Progress → **Volume**: total weight moved / sets / reps per week or month, stacked by muscle group, with trend vs the previous period
- Progress → **By exercise**: top weight, estimated 1RM (Epley), volume, PR markers
- History: month-grouped past sessions, editable in place
- JSON export/import for backup and migration
- **AI access**: copy a progress report to paste into any AI chat, or share one read-only link that assistants can open to answer “how's my progress?”
- **Coaches**: give an AI assistant its own private link and it can queue future workouts onto your phone, with target weight, sets and reps filled in. A coach can never change or delete anything you have logged

## Install on your phone

- **iPhone**: open the URL in Safari → Share → **Add to Home Screen**. (Timer banner notifications need iOS 16.4+ and the installed app; the in-app timer and sound always work.)
- **Android**: open in Chrome → ⋮ menu → **Add to Home screen** → Install.

Because data is per-device, installing from the same URL on two phones gives two completely independent copies.

## Importing existing workout logs (for humans and AI agents)

The app imports a single JSON file via **Settings → ⬆ Import backup**. Importing **replaces all current data** (the app warns first). To convert logs from another app or spreadsheet, generate a file matching the schema below — the canonical type definitions are in [`src/types.ts`](src/types.ts) (`AppData` and friends).

### Backup file schema

```jsonc
{
  "exercises": [        // the exercise library
    {
      "id": "sq1",                  // any unique string; referenced by workouts & sessions
      "name": "Squat",
      "type": "barbell",            // "barbell" | "ezbar" | "dumbbell" | "cable" |
                                    // "landmine" | "calisthenics"
      "muscleGroup": "Legs",        // "Chest" | "Back" | "Shoulders" | "Biceps" | "Triceps" |
                                    // "Legs" | "Core" | "Full Body" (glute work is Legs;
                                    // old "Glutes" data is read as Legs)
      "goal": { "kind": "setsreps", "sets": 5, "reps": 5 },
      // or an interval goal:
      // "goal": { "kind": "interval", "activeSec": 45, "restSec": 30, "intervals": 3 },
      "perSide": false,             // optional; true = the logged weight is one limb's load,
                                    // so volume counts it twice. Only meaningful for
                                    // "dumbbell", "cable" and "landmine" (where the editor
                                    // calls it Single arm / Dual arm). Omitted → defaults to
                                    // true for "dumbbell", false for every other type.
      "pinned": false               // optional
    }
  ],
  "workouts": [         // Saved Workout templates (can be empty [])
    {
      "id": "w1",
      "name": "Leg Day",
      "exerciseIds": ["sq1"],       // must reference exercises[].id
      "pinned": false               // optional
    }
  ],
  "sessions": [         // the actual training history
    {
      "id": "s1",
      "workoutId": "w1",            // "" for freeform sessions with no template
      "workoutName": "Leg Day",     // snapshot; shown even if the template is deleted
      "date": "2026-07-20",         // YYYY-MM-DD (local date of the session)
      "startedAt": 1784998800000,   // epoch milliseconds: when Start was tapped; used for ordering
      // optional, written by the app as you train (leave them out when importing old logs):
      // "endedAt": 1785002400000,   // epoch ms when Finish was tapped
      // "tz": "America/Chicago", "utcOffsetMin": -300,   // the phone's zone when the session started
      "finished": true,             // true for all historical sessions
      "notes": "",
      "entries": [
        {
          "exerciseId": "sq1",      // must reference exercises[].id
          "goalKind": "setsreps",
          "weight": 185,            // total bar weight (or added weight for calisthenics); 0 = bodyweight
          "targetSets": 5,          // goal snapshot at the time of the session
          "targetReps": 5,
          "reps": [5, 5, 5, 4, null] // one slot per set: reps done, null = set not attempted;
                                     // may be longer than targetSets (extra sets)
        }
        // optional "setTimes": [1784999100000, null, ...]: epoch ms each set was logged, one
        // slot per slot in "reps" (null = no time). Drops may carry their own "setTimes".
        // optional weight changes after the main sets, heavier or lighter (named
        // "drops" for history; one lighter than the row before it is a drop set):
        // "drops": [ { "weight": 155, "reps": [5, 5] }, { "weight": 95, "reps": [7] } ]
        // interval entries instead use:
        // { "exerciseId": "...", "goalKind": "interval", "weight": 0,
        //   "targetSets": 3, "targetReps": 1, "reps": [1, 1, 1],
        //   "intervalSpec": { "activeSec": 45, "restSec": 30, "intervals": 3 } }
      ]
    }
  ],
  "settings": {         // optional — anything missing is backfilled with defaults
    "barWeight": 45, "ezBarWeight": 25, "weightStep": 5,
    "defaultTimerSec": 90, "unit": "lb",   // "lb" | "kg"
    "plates": [ { "weight": 45, "pairs": 2 }, { "weight": 25, "pairs": 1 } ]
  }
}
```

### Rules an agent must follow

1. `exercises`, `workouts`, and `sessions` must all be present as arrays (empty is fine); the import validates this.
2. Every `entries[].exerciseId` and `workouts[].exerciseIds` entry must match an `exercises[].id`, or those rows render as "(deleted exercise)".
3. IDs just need to be unique strings — `"bench"`, `"ex-001"`, anything.
4. Progress charts read `weight` and `reps` per session, ordered by `startedAt` — so give historical sessions accurate dates and monotonically ordered `startedAt` values (midnight of the date is fine: `new Date("2026-07-20").getTime()`).
5. Weights are in whatever `settings.unit` says; the app does not convert.
6. A set that "hit the goal" is `reps[i] === targetReps`; partial sets are smaller numbers; skipped sets are `null`.
7. Weight changes go in the entry's optional `drops` array, one object per weight changed to (heavier or lighter), each with its own `reps` list. A row lighter than the one before it is a drop set; a heavier or equal one is ordinary sets. They count toward sets, reps and volume at their own weight; top weight and estimated 1RM use the main `weight`/`reps` only.
8. For single-arm work, `weight` is the load on **one** side and `reps` are the reps **per** side — set `perSide: true` and the app doubles the tonnage for you. Don't pre-double either number yourself.

Sanity-check a generated file by importing it and looking at the Progress and History tabs.

## AI access: let ChatGPT, Gemini or Claude read your progress

There are three ways to give your log to an assistant, all in **Settings → AI access**. Use the first one if your assistant supports it: it is the only one that is live on every question.

### 1. Live connection (recommended): a connector the AI calls as a tool

A link depends on the assistant's web browsing, and that is a crawler/cache pipeline you don't control. ChatGPT was seen in this app's logs fetching the live page and still answering "cache miss" from an October copy. A **tool call** has no browser in between. The assistant's backend calls this server directly, and every call reads the synced data afresh.

**MCP connector**: `https://<your-deployment>/api/mcp` (Streamable HTTP, stateless, **no authentication**, read-only)

- **Claude** (claude.ai, desktop, mobile): Settings → Connectors → **Add custom connector** → paste the URL. Then ask "how's my training going?". Claude calls the tool.
- **ChatGPT**: Settings → Apps & Connectors → Advanced → turn on **Developer mode**, then **Create** a connector with the URL and "No authentication". Availability depends on your plan; check OpenAI's current docs if the option is missing.
- Anything else that speaks MCP over HTTP (Claude Code: `claude mcp add --transport http workout https://<your-deployment>/api/mcp`; Gemini CLI; Cursor).

| Tool | Returns |
|---|---|
| `get_progress_report` | The full report as text (`weeks`, `sessions` optional) |
| `get_exercise_history` | Every logged set of the exercises matching `exercise`, oldest first |
| `get_raw_export` | The raw backup as JSON |
| `get_workout_timeline` | When each workout started and ended and when every set was logged, with the time zone, split into activity windows. For joining against heart rate (`date`, or `from`/`to`, or the last `sessions`) |
| `get_muscle_levels` | Each muscle group's level, consistency bar, and which groups are due or losing progress |
| `search` / `fetch` | The pair ChatGPT connectors and deep research look for. `search` returns the report plus matching exercises; `fetch` returns one in full |

**ChatGPT Custom GPT Action**: create a GPT → Configure → **Actions** → **Import from URL** → `https://<your-deployment>/openapi.json`, with authentication **None**. The Action calls `/api/report`, `/api/report/exercise?name=`, `/api/report/timeline` and `/api/report/export`. These return plain JSON, `no-store`, never redirected, read fresh on every call.

### Coaches: let an assistant queue your next workout

A coach is an AI assistant with **its own private connector URL**, made in **Settings → AI access → Coaches**. It looks like `https://<your-deployment>/api/mcp/wt_…`; the last part is the credential, shown once when you create it. Add it to the assistant exactly like the connector above (still "no authentication": the secret is in the URL, because that is the one thing every assistant's connector form accepts). Make one per assistant, so each can be revoked on its own.

A coach is either **read only** or **can queue workouts**. One that can queue gets four more tools:

| Tool | Does |
|---|---|
| `list_exercises` | The library with ids (all connections have this) |
| `list_planned_workouts` | What is queued or in progress; `include_past` adds finished, cancelled and dismissed ones (all connections) |
| `create_planned_workout` | Queues a workout: name, optional date, and exercises with target weight, sets, reps and an optional cue. Sending the same one twice does not duplicate it |
| `update_planned_workout` | Changes a queued workout that has not been started |
| `cancel_planned_workout` | Withdraws a queued workout that has not been started |
| `add_exercise` | Adds an exercise the library lacks. It can only add: never rename, change or remove one |

Queued workouts appear on the Train screen under **From your coach**. Tap **Start** and one becomes an ordinary session with the coach's targets and notes filled in; change anything you like as you go. The queue is cached on the phone, so it is there in a gym with no signal. The app fetches it on launch and whenever it comes back to the front (nothing can push into a phone; it pulls).

**What a coach cannot do.** Who may write what is fixed by where things are stored, not by a rule a tool could forget:

| | Phone (sync key) | Coach link |
|---|---|---|
| Workout log (`progress/latest.json`) | writes | reads only |
| Planned workouts (`coach/plans/`) | reports started / done / dismissed | writes the content |
| Exercise library | writes | may add; the phone takes the addition in |

No tool takes a session, and no code on the coach side writes the log. `test/coach.test.ts` runs every coach tool and every phone-side coach action, including hostile arguments aimed at the log, and checks the log is byte-for-byte unchanged and that no write landed outside `coach/`.

**Making the log private.** Under Coaches, **Turn off open links** makes `/api/mcp` (without a coach link), `/progress`, `/live/…`, `/api/progress` and `/api/report` answer 403. Coach links keep working. Open links stay **on** until you turn them off, so nothing that already works breaks. Revoking a coach stops its link at once; workouts it already queued stay.

Every answer says **Last phone sync** (when the phone uploaded) and **Served** (now). "Live" means live as of the phone's last upload. The app uploads on launch, about 15 seconds after you stop tapping, and when you leave the app.

### 2. Copy and paste, and 3. a link

- **📋 Copy report for AI**: copies the whole progress report as text. Paste it into any chat. It works with every assistant and needs no sync or setup.
- **A link**: turn on sync, and the app uploads its data (the same JSON as **Export backup**) whenever it opens and after each burst of logging. **🔗 Copy link prompt for your AI** then gives you a message pointing at:

```
https://<your-deployment>/live/<stamp>
```

`<stamp>` is new every time you copy the link, and the server ignores it. It is in the **path** because AI assistants don't always fetch live. ChatGPT, for one, can answer from its own stored copy of a URL, and those caches often ignore query strings.

**Bare links redirect.** `/progress`, `/progress.txt`, `/api/progress` and `?view=export` (and old `?t=` links) answer with a `302` to a brand-new `/live/<stamp>` URL. `?sessions=` and `?weeks=` are kept. The redirect itself is `no-store`, so following any link always lands on live data.

**A `/live/<stamp>` page may be stored by the reader** (`Cache-Control: public, max-age=300`, no robots directives). Vercel's own edge still never caches it (`Vercel-CDN-Cache-Control: no-store`). This is deliberate. ChatGPT's fetcher was seen in the logs receiving the live page and then still reporting "cache miss": its fetch layer only passes on pages it is allowed to keep, and `no-store` / `noindex` told it not to. A stored copy of a `/live` URL can't go stale in a way that matters, because the next copied link is a new URL.

Each report shows **Data as of** (the phone's last sync) and **Served at** (when the server built that copy). If "Served at" is well before now, the assistant is reading a cached copy. Copy a fresh link and try again. Every read is logged with its user agent in the Vercel function logs, so you can check whether an assistant's request reached the server at all.

`/live/<stamp>/progress.txt`, `/live/<stamp>/progress.json` and `/live/<stamp>/export.json` serve the text, JSON and raw-backup versions.

Assistants that browse (ChatGPT, Claude) can open that link themselves. Some won't (the Gemini app declined to open the JSON link). For those, use **Copy report for AI**.

| Request | Returns |
|---|---|
| `GET /progress` | The report as a plain web page (no scripts). It starts with how to read the data, then: overview, last 28 days vs the 28 before, weekly totals by muscle group, per-exercise bests (top weight, estimated 1RM) and recent logs, and the last 10 workouts in full. |
| `GET /progress.txt` | The same report as plain text (Markdown). |
| `GET /api/progress` | The same report as JSON. |
| `?sessions=50&weeks=52` | More history on any of the above (max 500 sessions / 104 weeks). |
| `GET /api/progress?view=export` | The raw backup file, identical to Settings → Export backup. |
| `PUT /api/progress` | Used by the app. Needs `Authorization: Bearer <sync key>`. |

**Reads are open by default**: anyone with the URL can read your workouts and settings, until you turn off open links (Settings → AI access → Coaches) and give each assistant a coach link instead. There are no names, emails or other personal details in the data. Responses send `X-Robots-Tag: noindex`, so search engines won't index them. **Writes need the sync key.** When you tap **Turn on sync**, the phone generates a random key. The first key that syncs claims the link, and the server keeps only its hash. After that, nobody else can overwrite your data.

**One-time server setup (Vercel):** go to **Storage → Create → Blob**, choose **Private**, connect it to this project, and redeploy. That's all. It sets `BLOB_READ_WRITE_TOKEN`.

**New phone?** Before switching, tap **Copy sync key** on the old one, then use **Moving from another device? Use its key** on the new one. **Lost the key?** Set a `SYNC_TOKEN` environment variable on Vercel to a 32-character hex string (e.g. `openssl rand -hex 16`), redeploy, and enter that same value as the key on your phone. It takes the link back.

Sync is one-way (phone → server), and the last device to upload wins. Use it from the one device you actually log on.

## Muscle Levels

Nothing here is stored: levels are worked out from the log each time, by the same code on the phone and on the server (`api/_lib/levels.ts`, where every number below is a named constant in `LEVEL_RULES`). Change an exercise's muscle group and its whole history moves with it.

**Level** counts hard sets, not pounds. Each set is compared with the best you have shown on that exercise in the last 120 days (estimated max, Epley): at 85 % of it or more the set is worth one effective set, below 50 % nothing, and in between it ramps up steeply, so 100 × 10 when your best is 150 × 10 earns about a third of a set. Drop sets (a weight change to a lighter weight) earn at least half a set, and sets after a change to a heavier or the same weight count as ordinary sets, milestones included; a timed round earns by its length. Returns diminish twice over: in one workout the first 8 effective sets for a muscle count fully, the next 4 at half and the rest at a fifth, and over any 7 days the first 12 count fully, the next 4 at half and the rest at a fifth; a set counts at the lower of the two. One effective set is 10 XP; level 2 costs 200 XP and each level after that costs 40 more than the last. Glute work counts as Legs. A Full Body exercise gives three quarters of a set to Legs, half to Back and a quarter to Core.

**Weekly target.** Each muscle has a target of hard sets a week (Chest and Back 6, Shoulders 5, Biceps and Triceps 4, Legs 8, Core 3). The Train tab and the coach show how far the last 7 days are from it.

**Milestones** reward getting stronger, not just showing up. For each lift, the average estimated max of your first two full working sets (3–15 reps, warm-ups left out) in a finished workout is compared with that lift's baseline. Beat it by 3.5 % or more, then beat it by that much again in a later workout within 56 days (within 2 % of the first), and the muscle gets +20 XP and the lift a new baseline. Full Body lifts count toward Legs. Workouts are only compared like with like (how many sets for the muscle came before, or untimed history with untimed history). At most one milestone per muscle every 28 days, and none while it is rebuilding lost XP.

**Consistency bar.** About two hard sets fill it and it drains to empty in 7 days. Once it is empty the muscle loses XP every day: 0.5 % a day for the first week, 0.75 % for the second, 1 % after that, but never more than 10 XP a day. It never falls below half of that muscle's best-ever XP, and while it is below its best, training earns 1.5× until it is back. The home screen warns when a muscle has two days or less left, and the Train tab shows a dot when one is under a day or already losing XP.

A coach sees the same numbers through `get_muscle_levels`.

## Run it yourself / make your own version

Requires Node 18+.

```bash
npm install
npm run dev        # local dev server
npm run build      # production build to dist/
npm test           # unit tests (vitest)
npm run typecheck
```

To run your own copy: **fork this repo**, then deploy the fork to any static host. On Vercel it's zero-config — import the fork at [vercel.com/new](https://vercel.com/new) and every push to `main` deploys automatically. Or deploy from the command line:

```bash
npm i -g vercel
vercel deploy --prod
```

Your deployment is fully independent — your data, your URL, your edits. Pull upstream changes whenever you want the latest features. To move your training data between deployments, use **Settings → Export backup** on the old one and **Import backup** on the new one.

## Stack

React 18 + TypeScript + Vite + [vite-plugin-pwa](https://vite-pwa-org.netlify.app/). No analytics. The Vercel functions (`api/progress.ts` for sync and the report, `api/mcp.ts` for assistants, `api/report.ts` for Custom GPT Actions, `api/coach.ts` for the phone's coach inbox) keep everything in one private [Vercel Blob](https://vercel.com/docs/vercel-blob) store: the synced log in one file, and one small file per coach link, planned workout and coach-added exercise under `coach/`.
