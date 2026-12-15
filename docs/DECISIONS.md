## Database: Neon Postgres (pooled connection, sslmode=verify-full)

**What problem does this solve?**
Free-tier Postgres with no hard expiry (unlike Render's 90-day free DB
deletion), avoiding silent data loss on a portfolio project that needs
to stay demoable indefinitely. Pooled connection host (`-pooler` suffix)
avoids exhausting Neon's free-tier direct-connection cap under concurrent
request load.

**What was traded away?**
Cross-provider latency (DB on Neon/AWS us-east-1, API deploying to Render)
instead of same-provider colocation. Also: Neon free tier scales compute
to zero on inactivity — first query after idle pays a cold-start penalty
of a few seconds. Mitigate by warming the DB before live demos.

**What breaks if you change it?**
Switching to the non-pooled host reintroduces the connection-exhaustion
risk under concurrent load. Downgrading sslmode from verify-full to
require/prefer (pg-connection-string's current aliasing) will silently
adopt weaker guarantees in pg v9 / pg-connection-string v3 per the
library's own deprecation warning — pin explicitly, don't rely on the
alias.

## Note: redundant index on users.email

The `UNIQUE` constraint on `users.email` already creates a backing index
automatically in Postgres. The migration also explicitly creates
`users_email_index`, which is redundant — harmless, but not necessary.
Left in place rather than migrated away, since a migration whose sole
purpose is removing a no-op index isn't worth the history noise. Future
migrations should rely on UNIQUE's implicit index and skip the explicit
createIndex call for uniqueness cases.

## Measured latency: Lagos to Neon (us-east-1)

Real-world round trip measured at ~1.5-1.8s per DB query from local dev
in Lagos to Neon's us-east-1 instance. This is steady-state network
latency, not just cold-start — confirmed by testing 3+ consecutive
requests after the initial cold-start call and seeing the number plateau
rather than continue dropping toward zero.

Consequence: registerUser was refactored from 2 queries (existence check
+ insert) to 1 atomic query (INSERT ... ON CONFLICT DO NOTHING RETURNING)
to cut one round trip on the register path, and — more importantly —
to close a race condition where concurrent registration attempts with
the same email could both pass the old check-then-insert sequence before
either completed.

Accepted tradeoff: total auth latency (register: ~2 round trips + bcrypt,
login/refresh: ~1 round trip + bcrypt) sits around 1.5-2.5s. Not fast,
but consistent with the Neon no-expiry tradeoff already documented above.
If this becomes a real UX problem later, the fix is deploying the API
closer to Neon's region (Render supports region selection) rather than
further query optimization — the bottleneck is network distance, not
query design.

## Interaction data model: text-scan + curated pairs, not full pairwise matrix

**What problem does this solve?**
openFDA (and every free drug data API) provides per-drug free-text
interaction warnings, not structured pairwise interaction pairs with
severity ratings. A full pairwise matrix (2,415 possible pairs across
70 drugs) authoritatively graded for severity does not exist at $0 —
that data is what DrugBank/Lexicomp charge for. Claiming otherwise
would mean fabricating clinical severity ratings, which is a real
liability for a health app, not a portfolio shortcut worth taking.

**What was traded away?**
Two-tier system instead of one clean table: (1) medications.interaction_notes
holds raw FDA label text per drug, checked at request time via text-scan
— broad coverage, no severity grading, full traceability to source.
(2) interactions table holds ~15-20 hand-curated, well-documented pairs
(warfarin+NSAIDs, statins+grapefruit family, MAOIs+SSRIs, etc.) with real
severity + citations — narrow coverage, high confidence, showcase-quality.
Neither tier alone is sufficient; together they're honest about what's
verified vs. what's a broad safety-net scan.

**What breaks if you change it?**
Populating interactions.severity for all 2,415 possible pairs without
per-pair verification reintroduces the exact fabrication risk this
design avoids. If a future paid data source (DrugBank API) is added,
is_curated distinguishes provenance rather than silently mixing verified
and unverified severity ratings in the same table.

## openFDA seed results: gliclazide gap + 16 drugs with no interaction_notes

**What problem does this solve / what happened?**
91/92 drugs in the seed list succeeded against openFDA. Two findings
worth documenting rather than treating as silent gaps:

1. **Gliclazide** is not FDA-approved in the United States and has no
   openFDA label record — this is a real limitation of relying on a
   US-only regulatory source for a global-scope app. It was manually
   added with interaction_notes sourced from the UK's Electronic
   Medicines Compendium (EMC) instead, with source_url explicitly
   noting this entry is manually curated, not an automated openFDA pull.

2. **16 drugs** (mostly OTC/older formulations — ibuprofen, aspirin,
   acetaminophen, diphenhydramine, loratadine, cetirizine, and others)
   returned a successful openFDA match but with no drug_interactions
   field populated in their label. This is not a script bug — some FDA
   labels genuinely don't populate this field, with interaction info
   sometimes living elsewhere in the label (warnings/precautions) or
   simply not required at the drug's approval vintage.

**What was traded away?**
Coverage completeness for source purity. Rather than scraping warnings/
precautions text as a fallback (noisier, less reliably interaction-specific,
harder to defend as "this is interaction data"), these 16 drugs simply
have no automated interaction_notes and rely entirely on the curated
interactions table (Option B) for any interaction coverage.

**What breaks if you change it?**
This is precisely why several curated pairs (ibuprofen+warfarin,
NSAIDs+lithium, etc.) are non-negotiable inclusions in the curated
interactions table — the automated text-scan tier is silent for these
drugs, so the safety-net value of the app for common OTC drugs depends
entirely on the curated tier, not the openFDA tier.

## Decision: Distinguish reassuring vs. warning matches in text-scan tier

**Date:** 2026-07-29
**Component:** `apps/api/src/services/interactions.ts`

### What problem does this solve?
The tier-2 text-scan matches a target drug's name inside another drug's raw
`interaction_notes` and surfaces an excerpt as a potential interaction. But FDA
label language sometimes uses that exact pattern to say the opposite — e.g.
lisinopril's label states digoxin can be co-administered "without evidence of
clinically significant adverse interactions." A naive substring match
surfaced this as if it were a risk warning, identical in shape to a genuine
one. In a medication-safety tool, a false positive isn't a cosmetic bug —
it's the tool crying wolf, which trains users to distrust or ignore real
warnings. This needed fixing before the tier could be trusted at all.

### What was traded away?
Precision for recall, in a bounded, explicit way. `NEGATIVE_PATTERNS` is a
keyword list (phrases like "without evidence of clinically significant,"
"no dose adjustment necessary") — not NLP, not sentiment analysis, not an
LLM call. It will not catch every negation phrasing an FDA label could use;
it only catches phrasings we've actually seen in the 92-drug corpus. That's
a deliberate scope limit, not an oversight — building a general negation
classifier is out of proportion to a $0-budget, 92-drug demo, and a keyword
filter is auditable in a way a black-box classifier isn't (relevant for a
health-adjacent tool where "why did it say this" needs a real answer).

### What breaks if you change it?
- If `NEGATIVE_PATTERNS` is removed: tier-2 reverts to conflating "no
  interaction" language with "warning" language — the original bug.
- If the corpus grows past the current 92 drugs: new negation phrasings
  will slip through undetected until manually found — this filter doesn't
  generalize, it's reactive to observed cases. Any future drug-list
  expansion should include a manual review pass over unusually-worded
  negative results.
- If `tier: "text-scan-reassuring"` and `tier: "text-scan-warning"` are
  collapsed back into one `tier: "text-scan"` value on the API response:
  the frontend (not yet built) loses the ability to visually distinguish
  the two, and the original ambiguity returns for the end user, not just
  internally.

### Verification
This issue was not caught during design or code review — it surfaced during
manual live testing against real openFDA data (lisinopril+digoxin), when the
returned excerpt read as a reassurance rather than a warning despite matching
the same text-scan logic as genuine risk pairs. Caught by inspecting actual
API output, not by anticipating the failure mode in advance.

Three cases checked against live data:
- warfarin + ibuprofen → curated tier, unaffected by this change (control)
- lisinopril + digoxin → correctly reclassified `text-scan-reassuring`
- phenytoin + digoxin → correctly remained `text-scan-warning`

**Related commit:** `045214c`

## Decision: Off-by-one in adherence summary date range

**Date:** 2026-08-01
**Component:** `apps/api/src/routes/adherence.ts`

### What problem does this solve?
`GET /adherence/summary?days=N` is meant to compute adherence over the last
N days (excluding today, since a slot that hasn't occurred yet shouldn't
count against the user). The initial implementation computed the range
start as `CURRENT_DATE - (N - 1)`, which combined with the "end at
yesterday" boundary produced a range spanning only N-1 days, not N. A
request for `days=7` returned 6 days of data. This was caught by seeding
a hand-calculable dataset (known total slots, known taken count, known
expected percentage) and comparing the endpoint's output against that
independently-computed answer, rather than just checking for a 200 and a
plausible-looking number.

### What was traded away?
Nothing — this was a straight bug fix, not a design tradeoff. The fix
removes the erroneous `- 1` so the range start is `CURRENT_DATE - N`,
giving exactly N days ending yesterday.

### What breaks if you change it?
If the `- 1` is reintroduced (e.g. during a future refactor of this query),
every adherence percentage silently understates the requested window by
one day, with no error or obviously wrong output - the bug only surfaces
by comparing against a hand-computed expected value, not from casual
testing. Any future changes to this query should be re-verified against a
seeded dataset with a known answer, not just spot-checked for
plausibility.

### Verification
Seeded 6 days of dose_logs for a test user_medications row (started_at =
7 days ago), with a deliberate gap on one day (no logs at all, which
should count as missed slots per the confirmed "ungated slots count as
missed" adherence design) and a mix of taken/missed/skipped statuses on
the other days. Hand-calculated expected result: 12 total slots, 8 taken,
66.7%.

- Before fix: `days=7` returned totalSlots=12 (should be 14) - silently
  dropped the started_at day from the range.
- After fix: `days=7` returned totalSlots=14, takenSlots=8, 57.1% -
  correctly includes the started_at day, which had no logs and
  therefore added 2 more missed slots to both total and denominator.
- `days=3` cross-checked by hand against the actual seeded rows for
  07-29 through 07-31: 6 slots, 5 taken, 83.3% - matched exactly.
- Confirmed the fix was tested against a freshly restarted server
  process (new pid), not a stale process from before the sed edit.

## Reminder Top-Up Job: Rolling Re-Schedule + Single-Process Worker Wiring

### What problem does this solve?
The reminder producer schedules a rolling 14-day window of BullMQ delayed
jobs at creation time. Without a top-up mechanism, that window is static
- users who keep a medication active past 14 days would simply stop
getting reminders once the originally-scheduled jobs ran out, with no
error or signal that anything was wrong. `runTopup()` re-calls
`scheduleReminderJobs()` for every `user_medications` row on a daily
schedule, relying on BullMQ's confirmed `jobId` dedup (see the `addBulk`
verification below) so the window keeps sliding forward automatically.

A second, separate problem this addresses: `apps/worker` previously had
no real entrypoint - the reminder consumer (`worker.ts`) was run directly
via `npx tsx src/worker.ts` all session, with no `start`/`build` script,
which was a hard blocker for Render deployment. `apps/worker/src/index.ts`
is now the real entrypoint, importing `worker.ts` for its side-effect
(starts the reminder consumer) and calling `scheduleDailyTopup()` on
startup, so a single process runs both the reminder consumer and the
topup scheduler/worker together.

### What was traded away?
Choosing a re-schedule-everything-daily approach over tracking explicit
"scheduled through" state per medication: simpler, no new DB column, no
risk of that tracking state drifting out of sync with what's actually in
Redis. Traded away: it's less efficient at scale (every active medication
gets a full `scheduleReminderJobs()` call every day, even though ~13 of
14 days are guaranteed no-ops) - acceptable at portfolio scale, would
need reconsideration at real user volume.

Choosing single-process worker wiring over separate processes for the
reminder consumer and the topup scheduler/worker: at portfolio scale (one
Render free-tier worker dyno, not yet deployed), splitting into two
processes means two Render services for no current benefit. Traded away:
process isolation - a crash in topup logic could take the reminder
consumer down with it, and vice versa. Accepted because this is a
portfolio project, not a system with an on-call rotation.

### What breaks if you change it?
If `scheduleReminderJobs()`'s jobId format ever changes (the
`{userMedicationId}_{scheduledDate}_{scheduledTime-with-dash}` scheme),
the dedup this whole design relies on breaks silently - old jobs and new
jobs would no longer collide on the same ID, and every daily top-up would
start creating true duplicates instead of no-ops. Any change to that ID
scheme needs to be re-verified against `getJobs(['delayed'])` counts
before shipping, the same way the original format was verified.

Splitting the single worker process into separate processes later is a
clean extraction, not a refactor - `topup.ts` already exports its
Queue/Worker/scheduler as standalone units with no hidden coupling to
`worker.ts`. This is the intended scaling boundary if reminder delivery
and top-up ever need independent deploys/restarts.

### Verification

**BullMQ `addBulk` jobId dedup** (unblocks the whole top-up design):
conflicting GitHub issue claimed `addBulk` might not dedupe by `jobId`
the way `.add()` does. Tested directly against the installed version
(`bullmq@5.80.9`): called `addBulk` twice with the same `jobId` but
different payloads, confirmed only 1 job existed in Redis afterward and
its data matched the FIRST call, not the second - genuinely ignored, not
overwritten.

**BullMQ repeatable-job dedup** (`apps/worker/scripts/test-topup-dedup.ts`):
called `scheduleDailyTopup()` twice, checked `topupQueue.getRepeatableJobs()`
after each call. Result: 1 job both times, identical `key`
(`3b4d34c8d0fe60c3ce393ef5a39d8483`) - confirmed BullMQ deduped by
`{name, pattern}` and did not create a duplicate on the second call, so
calling `scheduleDailyTopup()` on every worker process restart is safe.

**Full top-up cycle, live**: seeded a real `user_medications` row (27
jobs scheduled, hand-verified). Removed the 5 farthest-out jobs by exact
ID (simulating a partially-drained window). Recounted: 22. Called
`runTopup()` directly (not via the queue - the exported function itself).
Recounted: 29, not the expected 27. Diagnosed via a full sorted job
listing rather than assumed: real wall-clock time had passed between job
creation and the topup run, enough to cross a day boundary, so the
rolling 14-day window advanced by one day between the two steps. This
simultaneously (a) refilled the 5 removed slots, now back inside the
shifted window, and (b) added 2 new slots for the day newly entering the
window - 22 + 5 + 2 = 29, exactly. Confirmed via exact-ID lookup (not
just count) that the 5 originally-removed jobs specifically came back.
No duplicates, no stray dates in the full listing.

This test ended up exercising two behaviors in one run - intended
(gap-fill) and unplanned (window-advance) - both correct, which is a
stronger result than the originally planned test alone would have given.

**Cleanup verified**: DB cascade-delete on test user confirmed (`users`
and `user_medications` both 0 rows post-delete, checked directly, not
assumed from the delete query's own `RETURNING` clause). All 29 orphaned
Redis jobs explicitly removed (BullMQ jobs aren't foreign-keyed to
Postgres, so the DB cascade does not touch them) and reconfirmed at 0.
## Decision: Deferred - Forgot-password / account recovery flow
**Date:** 2026-09-03
**Component:** N/A - not yet built. Would touch `apps/api/src/routes/auth.ts`,
a new `password_reset_tokens` table, the existing Resend integration, and
two new frontend pages (`/forgot-password`, `/reset-password`).
### What problem does this solve?
Currently there is no way for a user who forgets their password to regain
access to their account - `apps/api/src/routes/auth.ts` only exposes
register/login/refresh/logout/me. A real user locked out today has no
path back in short of registering a new account, which would leave their
existing medications and history behind.
### What was traded away?
Development time now, in favor of finishing the higher-priority backlog
first (responsive/device-width testing, deployment to Render + Vercel,
end-of-project content deliverables). A full implementation is a genuine
feature addition, not a small one: token generation with expiry and
single-use enforcement, rate-limiting reset requests to prevent abuse, a
new transactional email template, and two new frontend pages with their
own validation/UX work. That scope doesn't fit into the current
polish/testing phase without materially delaying the things actually
blocking project completion.
The trigger for this decision was a low-stakes signal, not a production
need surfacing organically: a test account's password was forgotten
during local dev testing, solved immediately by registering a fresh test
account rather than needing real account recovery.
### What breaks if you change it?
Nothing breaks by deferring this - it's a missing feature, not a
regression. If revisited later, the existing Resend integration (already
wired up and verified working for reminder emails) means only the
token-generation/verification logic and the two new frontend pages would
need building, not a new email-sending integration from scratch. Should
be flagged as a known limitation in the project's README/article rather
than silently absent, so it reads as a deliberate scoping decision rather
than an oversight.
## Decision: Environment-scoped BullMQ queue prefixes for dev/prod Redis isolation
**Date:** 2026-09-18
**Component:** `apps/api/src/config.ts`, `apps/api/src/queue.ts`, `apps/worker/src/config.ts`,
`apps/worker/src/reminderQueue.ts`, `apps/worker/src/topup.ts`, `apps/worker/src/worker.ts`
### What problem does this solve?
Local dev on both machines and the eventual production deployment were all
sharing one Upstash Redis instance (Upstash's free tier allows only one
database per account, ruling out a second physical instance without
adding a payment method, which conflicts with the project's $0 budget
rule). Without separation, a locally-running `npm run dev` worker and a
deployed production worker would both consume from the exact same BullMQ
queues - local testing could touch real reminder jobs, and vice versa.
### What was traded away?
Nothing functionally - BullMQ's `prefix` option exists specifically for
this. `prefix: config.bullPrefix` was added to all 5 Queue/Worker
constructors, deriving the prefix automatically from `NODE_ENV`
(`'bull'` in production, `'bull-dev'` everywhere else) - no new required
environment variable, since `NODE_ENV` is already set correctly per
environment (Render sets `production`; local dev defaults to
`development`). The two queues now live in fully separate Redis key
namespaces on the same physical instance, at zero additional cost.
### What breaks if you change it?
If `NODE_ENV` is ever misconfigured on either environment - most
plausibly, Render silently not setting `NODE_ENV=production` as
expected - the prefixes would silently collapse back to the same value
and the isolation would vanish with no error or warning. This must be
explicitly verified once Render is set up, not assumed correct from the
config alone.
### Verification
Restarted both `apps/api` and `apps/worker` locally after the change.
`apps/worker`'s daily top-up job, on this restart, correctly did NOT
immediately fire (unlike prior sessions, where it fired right away) -
confirmed this is expected, not a regression: the previous behavior was
an overdue repeatable job under the old, now-isolated `bull` prefix
firing immediately on boot; a brand-new repeatable job under the fresh
`bull-dev` prefix has no backlog and correctly waits for its real next
scheduled time. Separately, added a real test medication
(acetaminophen) through the running app: `POST /user-medications`
returned `201` with `jobsScheduled: 14`, confirming the producer side
(`apps/api/src/queue.ts`) successfully scheduled real jobs under the new
prefix with no errors.
## Decision: apps/worker deployed as a separate Render Web Service, not run in-process
**Date:** 2026-09-25
**Component:** apps/worker (new Render service, name TBD), external uptime pinger (provider TBD)
### What problem does this solve?
Render's free tier has no Background Worker service type - only Web
Service, PostgreSQL, Redis, and static sites get free instances.
Running apps/worker in-process inside apps/api would avoid this
entirely, but would undermine the project's explicit goal of
demonstrating distributed job processing and API/worker separation
for fintech interviews - apps/worker already exists as its own app
for that reason. Deploying it as a second free Web Service (with a
dummy /health route satisfying Render's health-check requirement,
since the worker itself has no real HTTP surface) keeps the
architectural separation intact at zero cost.
### What was traded away?
Free Web Services spin down after inactivity, same as apps/api. A
sleeping worker means scheduled reminder jobs don't fire until
something wakes the service back up - unacceptable for a
"reminder" feature whose entire point is firing on time. An external
uptime pinger (provider TBD - UptimeRobot or cron-job.org, free tier)
hitting both apps/api and apps/worker's /health endpoints on an
interval is required to keep both services warm. This adds an
external dependency the architecture didn't need before, and pinging
on a ~5-10 minute interval still leaves an imprecise worst-case delay
window, not true real-time delivery.
### What breaks if you change it?
If the pinger is removed or misconfigured, both services silently
fall back to spin-down behavior - no error, reminders just stop
firing until an inbound request happens to wake the service. If
apps/worker is later merged back into apps/api to simplify ops, the
distributed-worker story this project is meant to demonstrate is
lost, and the two would need to be pulled apart again to get it back.

### Follow-up verification (2026-09-29)
Deployed medtrack-worker to Render. Confirmed live, not just assumed:
startup log shows the health server binding to Render's injected
PORT (not the local 4001 fallback), and the worker correctly drained
the real overdue bull-prefix backlog on boot (~12 days of jobs,
2026-09-17 through 2026-09-29) - jobs completed, self-skipped
correctly where their user_medications row no longer existed, or hit
the expected Resend sandbox restriction. No unexpected errors. This
closes the open risk flagged in the original 2026-09-18 entry: NODE_ENV
is genuinely set to production on Render, confirmed by bullPrefix
correctly resolving to 'bull' rather than silently collapsing to
'bull-dev'.

Also hit and fixed a real deploy-time bug: REDIS_URL's value was
accidentally set to the literal string "REDIS_URL" instead of the
actual connection string, likely from copying a masked field between
Render's two services. Surfaced immediately and loudly as
getaddrinfo ENOTFOUND REDIS_URL rather than failing silently -
corrected by re-pasting fresh from Upstash's console, and the other
three variables (DATABASE_URL, RESEND_API_KEY, NODE_ENV) were
re-checked individually to rule out the same mistake elsewhere.

## Decision: Route all BullMQ Queue and Worker construction through one prefix-binding factory
**Date:** 2026-12-06
**Component:** packages/shared (bull.ts), apps/api, apps/worker, scripts/check-bull-constructors.js
### What problem does this solve?
Queue-prefix isolation (bull in production, bull-dev elsewhere) depended on
five separate constructor call sites each remembering prefix: config.bullPrefix.
BullMQ (5.80.9) silently falls back to the prefix "bull" when one is omitted,
and "bull" is the production prefix, so a missed constructor is harmless in
production but in a development process quietly writes into the production
namespace of the shared Redis instance. Manual review of the five sites was
the only protection.
### What was traded away?
A small abstraction layer and a shared-package dependency on the factory.
The boot assertion is weak on its own: the factory sets the prefix and the
assertion reads it back, so it only fails if an instance's opts are mutated or
if nothing registered. Its real value is the registered-nothing check and the
startup log line as evidence in production. It also cannot see a constructor
that bypasses the factory (confirmed in testing: it still passed), so a
separate static guard is needed. Static text matching is evadable by alias,
namespace import or require(), so the guard controls imports of the
constructor classes instead. It still cannot stop deliberate evasion such as
building the module name in a string. Known gaps in the first version of the
guard, to be closed in a follow-up commit: export * as, template-literal module
specifiers, and a // inside a string literal hiding the rest of that line from
the scan. A second createBullFactory call with a hardcoded prefix would also
pass, so that call should be restricted to the per-app bull.ts files.
### What breaks if you change it?
Removing the factory brings back review-only enforcement. Constructing a
queue directly anywhere outside packages/shared/src/bull.ts fails the guard.
Moving the boot assertion after any await would let a worker on the wrong
prefix fetch a job before the check runs. A check that registered nothing
throws on purpose; if construction becomes lazy it will fail loudly and need
revisiting. Prefixes remain logical separation on one Redis instance, not
separate credentials, quotas or failure domains.

### Follow-up: guard gaps closed (2026-12-14)
The four gaps listed above are closed before first push. The guard now
accepts backtick module specifiers, catches export * as, walks strings and
template literals so a // inside one no longer hides the rest of the line,
and only allows createBullFactory in apps/<app>/src/bull.ts. It also stops
flagging new Worker in files that import Worker from worker_threads.
scripts/check-bull-constructors.test.js (node:test, no dependencies) covers
20 bypass forms and 7 legitimate forms; the original guard failed 8 of those
29 tests. Remaining limits: regex literals are not tracked, so a regex
containing // can still hide the rest of its line, and a module name built
at runtime is invisible to any static check.

## Decision: Auth hardening - working sign-out, refresh token rotation, login rate limits
**Date:** 2026-12-14
**Component:** apps/api (routes/auth.ts, services/auth.ts, services/attempt-limiter.ts, refresh_tokens migration), apps/web (lib/api-client.ts)
### What problem does this solve?
Four gaps, three of them found by reading the code, not assumed:
1. Sign out never worked in the browser. apps/web sent
   `Content-Type: application/json` on every request, including the
   bodiless `POST /auth/logout`. Fastify rejects that with
   `400 FST_ERR_CTP_EMPTY_JSON_BODY` before the route runs, so the refresh
   token was never revoked and the cookie never cleared; the frontend
   swallowed the error and the next page load silently refreshed the
   session. The curl checks in BUILD_LOG passed because curl sent no
   Content-Type. The client now sends it only when there is a body.
2. Even when logout ran, `clearCookie` passed only `path`. In production the
   cookie is `SameSite=None; Secure`; a cross-site clear with the default
   `SameSite=Lax` and no `Secure` is ignored by browsers. Setting and
   clearing now share one options function.
3. `/auth/refresh` did not rotate the refresh token (a deliberate earlier
   choice), so a stolen token worked for its full 7 days. It now rotates
   on every refresh, with reuse detection.
4. Login and register had no rate limit.
### How rotation works
One SQL statement revokes the old row, sets `replaced_by` to its successor
and inserts the successor, keeping the old `expires_at` (sessions still end
7 days after login, as before). The row lock means concurrent refreshes with
one token serialise; exactly one rotates. A rotated token presented again
within 30 seconds gets an access token and no new cookie, if its successor
is still live: that covers two tabs refreshing at once. After 30 seconds,
or a token revoked by logout, it is refused. A rotated token presented after
30 seconds is treated as a stolen copy and every session for that user is
revoked.
### Rate limits
In-memory fixed windows: 20 login or register requests per IP per 15
minutes, and 5 failed logins per email per 15 minutes (reset on success).
`trustProxy` is on in production (TRUST_PROXY overrides) so Render's proxy
IP is not shared by every user.
### What was traded away?
- Counters live in one process: a restart resets them, and a second
  instance would keep its own. Move them to Redis if the API scales out.
- The leftmost X-Forwarded-For entry can be faked, so the per-IP limit can
  be dodged; the per-email limit cannot. The per-email limit also lets
  someone lock a known email out for 15 minutes.
- A stolen token replayed within 30 seconds of a rotation still gets one
  15-minute access token.
- One extra round trip only on failed refreshes (the classification query).
- Still open, not fixed here: register returns 409 for an existing email,
  so accounts can be enumerated (the IP limit slows it); emails are not
  case-normalised; `JWT_REFRESH_SECRET` is required but unused, since
  refresh tokens are random strings, not JWTs; old `refresh_tokens` rows are
  never deleted.
### What breaks if you change it?
Dropping `replaced_by` breaks reuse detection (rotated and logged-out
tokens look the same). Setting the grace window to 0 logs users out when
two tabs refresh together. Removing trustProxy makes every user share one
IP bucket behind Render, so 20 requests from anyone locks everyone out.

### Follow-up: same-site API proxy for Safari (2026-12-14)
Safari blocks third-party cookies, and `medication-adherence-checker.vercel.app`
and `medtrack-api-wuad.onrender.com` are different sites (both parent domains
are on the Public Suffix List), so Safari users lost their session on every
reload. `apps/web/next.config.ts` now rewrites `/api/v1/*` to
`API_PROXY_TARGET` (server-side, read at build, required on Vercel), and
`apps/web/lib/api-client.ts` calls relative `/api/v1/...` URLs. The cookie
is first-party, so the API now sets it `SameSite=Lax` (`COOKIE_SAMESITE=none`
restores the old cross-site mode). Chosen over a custom domain because it is
free and needs no DNS; a custom domain becomes the better option if one is
bought for Resend's sending domain.
Traded away: one extra hop through Vercel on every API call, and Vercel's
origin timeout (two minutes) now bounds Render cold starts. The API's
onrender.com URL stays public. `NEXT_PUBLIC_API_URL` is no longer read.
Existing sessions live on the old cookie domain, so everyone signs in once
after the switch.

### Follow-up: the smaller items left open (2026-12-15)
Four of the five items in "Still open" above, plus one found in the code:
- **Emails are lowercased.** `normaliseEmail` in `services/auth.ts` trims and
  lowercases every email the API stores or looks up, and migration
  `1797361200000_lowercase-user-emails` lowercases existing rows and adds a
  CHECK (`users_email_lowercase`) so nothing stores mixed case again. If two
  existing accounts differ only in case the migration stops and says how
  many; merging them is left to a person.
- **Login costs the same for an unknown email.** It used to return before
  bcrypt when the email had no account, so the response time showed which
  emails exist. It now checks the password against a dummy hash made once at
  the real cost.
- **`JWT_REFRESH_SECRET` is gone.** Refresh tokens are random strings, not
  JWTs, so it was required and never read. A leftover value is ignored.
- **Expired `refresh_tokens` rows are deleted** at API start-up and every 24
  hours (`deleteExpiredRefreshTokens`). A rotation chain shares one
  `expires_at`, so a chain goes in one statement, and an expired token was
  already refused before its other columns were read.
- **Sign-up still answers 409 for a registered email, on purpose.** Hiding it
  needs a sign-up that says "check your inbox" for both cases, which needs
  email to real users. The worker sends from Resend's test address, which
  only delivers to the Resend account owner, so that flow cannot work
  without a sending domain. Instead sign-ups get their own limit: 5 per IP
  per hour, on top of the shared 20 per 15 minutes. That turns bulk checking
  into 5 emails an hour per IP. Revisit with email verification once a
  domain is bought (the same domain would also suit the Safari proxy, above).

Traded away: an email typed in mixed case is stored lowercased, so the
letter case a user typed is not kept. Five sign-ups an hour from one IP is
tight for a shared office or school network. The access token still lives
up to 15 minutes after logout, by design.

## npm audit clean-up (15 Dec 2026)

Render's build reported 17 vulnerable packages (8 moderate, 7 high, 2
critical). Fixed with upgrades inside each package's major version only:
- **next 16.3.0 -> 16.4.6** (and eslint-config-next to match). Critical:
  several remote code execution and cache-leak advisories, all fixed by
  16.4.5. Took the 16.4 line instead of 16.5.2, which came out the same day.
- **fastify ^5.10.0 -> ^5.12.10.** High: auth bypass through malformed URLs
  reaching not-found handlers, schema validation bypasses, and
  X-Forwarded-* spoofing with a hop-count `trustProxy`. Also pulls patched
  fast-uri (used by fastify's validator and serializer).
- **node-pg-migrate ^9.0.0 -> ^9.0.1** so it can use glob 14 (glob and
  minimatch moderate advisories; migration CLI only).
- `npm audit fix` (no `--force`) for the rest: sharp (Next's image library),
  source-map-js (build only), and dev-only tooling: cross-spawn (the
  critical one, Windows-only, used by eslint), brace-expansion, js-yaml,
  zod, typescript-eslint.

Result: `npm audit` reports 0 vulnerabilities.

One code change came with fastify 5.12: it no longer accepts a hop count
for `trustProxy` (the types drop `number`, and at run time a number now
trusts no proxy). `TRUST_PROXY` used to accept a hop count, so
`parseTrustProxy` now accepts only "true" or "false" and refuses anything
else at start-up. Production leaves it unset (true), so nothing changes
there.
