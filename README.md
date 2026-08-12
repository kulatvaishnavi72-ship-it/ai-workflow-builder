# AI Agent Workflow Builder

A mini n8n for chaining AI agent steps, built on nhost + Hasura + Postgres + Next.js.

## Setup

1. **nhost project**: `nhost init` (or create one at app.nhost.io). Note your subdomain/region.
2. **Run the migrations**: apply `migrations/0001_init.sql`, then `0002_seed_demo.sql`
   (after filling in real user ids), then `0003_results_and_events.sql`, against the
   Postgres instance (`nhost postgres` connection string, or paste into the Hasura
   console's SQL tab).
3. **Hasura metadata**: apply `hasura/metadata/databases/default/tables/tables.yaml`
   (table tracking + relationships + permissions), `hasura/metadata/actions.yaml`
   (Action defs), and `hasura/metadata/event_triggers.yaml` (notify + db_event) via
   the Hasura console UI, or `hasura metadata apply` if using the CLI.
4. **Action handler**:
   ```
   cd functions
   npm install
   HASURA_GRAPHQL_ENDPOINT=<your endpoint> HASURA_ADMIN_SECRET=<secret> \
   EVENT_TRIGGER_SECRET=<random-string> LLM_API_KEY=<optional> npm start
   ```
   In a second terminal, start the scheduled-trigger poller: `npm run cron`.
   Deploy both anywhere reachable by Hasura (Render/Railway/Fly). Set `ACTION_BASE_URL`
   in `actions.yaml` and `event_triggers.yaml` to that URL.
   **No LLM key?** The handler falls back to a disclosed stub with an 800ms artificial delay —
   see `callLLM()` in `functions/actionHandler.js`.
5. **Frontend**:
   ```
   cd frontend
   npm install
   NEXT_PUBLIC_NHOST_SUBDOMAIN=... NEXT_PUBLIC_NHOST_REGION=... npm run dev
   ```
   Deploy to Vercel with the same env vars for the hosted URL.

## Schema reasoning

Role lives on `org_members`, not on the user row — every permission check becomes one join
(`org_members` filtered by `user_id` + `org_id`) instead of maintaining role state in two
places. `workflow_runs` and `step_runs` intentionally have **no direct insert/update
permissions** for any user role — they're only ever written by the Action handler running
as admin. This forces every run to go through quota checks and role checks in code, closing
off a path where someone could `insert_workflow_runs` directly via GraphQL and skip
authorization entirely.

## Two permission layers, enforced differently

**Layer 1 (org + role scoping)** lives entirely in Hasura's declarative permissions
(`tables.yaml`). Every select/insert/update filter walks the relationship chain back to
`organization.members.user_id = X-Hasura-User-Id`, so an editor in Org A can't see or touch
Org B's rows even with an identical role — there's no session variable to spoof and no
direct-ID path around it, because the row itself isn't visible if the join fails.

**Layer 2 (step-level gating)** is split two ways:
- *Structural* restrictions (only owners create `db_write`/`webhook`/`notify`) are still
  expressible as Hasura permissions — see the `_and` checks in `workflow_steps` and
  `workflow_triggers` insert permissions in `tables.yaml`.
- *Mid-execution* restrictions (approving a paused `approval_gate`) are **not** a database
  permission at all. `approveStep` is a Hasura Action; the handler (`functions/actionHandler.js`)
  looks up the caller's role in the run's org and rejects before resuming execution. This has
  to be code, not a row filter, because "resume a paused background process" isn't a row
  read/write — there's no row being updated by the approver except as a side effect of a
  decision the handler makes.

## Approval-gate pause/resume

`triggerWorkflowRun` and `approveStep` both call a shared `executeFrom(runId, workflowId,
startAfterStepOrder)` function. On hitting an `approval_gate` step, it sets `step_runs.status`
and `workflow_runs.status` to `paused` and **returns** — it does not keep looping. `approveStep`
marks that step `succeeded` (with `approved_by`/`approved_at`) and calls `executeFrom` again
with `startAfterStepOrder` set to the approved step's order, so it picks up exactly where it
left off using the same step-execution code path (retries, conditional branching, etc. all
still apply to steps after the gate). Because both entry points write to the same
`step_runs`/`workflow_runs` rows throughout, the `step_runs` subscription reflects pause and
resume live with no polling.

## What's stubbed / simplified given time constraints

- `db_write` now persists into a real `workflow_results` table (added in
  `migrations/0003_results_and_events.sql`) instead of a no-op stub.
- `notify` is wired as a genuine Hasura Event Trigger (`on_notify_step_dispatch`
  in `hasura/metadata/event_triggers.yaml`) that fires on `step_runs` insert
  and POSTs to Slack if `SLACK_WEBHOOK_URL` is set — falls back to a log-only
  no-op otherwise.
- `db_event` trigger: `incoming_events` table + `on_incoming_event_start_run`
  Event Trigger auto-starts a run when a row is inserted — insert a row via
  the app (owner/editor only) or directly via SQL to demo it.
- `scheduled` trigger: `functions/scheduled/cronRunner.js` ticks every
  minute and starts runs for any `workflow_triggers` row of type `scheduled`
  whose cron config is due. **This is the lowest-priority piece — the
  assignment only requires one trigger beyond manual, and webhook is
  simpler to demo live. Skip running `cronRunner.js` entirely if you're
  short on time; it isn't needed for the Final Task.**
- **Org creation has no self-serve UI.** A brand-new org has no members yet,
  so Layer 1 permissions (which require existing membership to write
  anything org-scoped) block a plain insert. The clean fix is a
  `createOrgAndOwner` Action (admin-role, same pattern as `triggerWorkflowRun`)
  — not built here for time. **Use `migrations/0002_seed_demo.sql` to seed
  your two demo orgs directly via SQL instead**, which is faster anyway for
  a live walkthrough.
- Frontend styling is intentionally minimal — functionality over polish given the deadline.

## Extra env vars for the additions above

```
EVENT_TRIGGER_SECRET=any-random-string   # shared secret between Hasura Event Triggers and the handler
SLACK_WEBHOOK_URL=optional-slack-incoming-webhook-url
ACTION_BASE_URL=https://your-deployed-handler.example.com   # used by event_triggers.yaml and cronRunner.js
```

## Priority order if you're short on time

1. Manual trigger + core execution loop (llm_call, http_request, conditional_branch, approval_gate) — this is graded above everything else.
2. Webhook trigger (the one "beyond manual" trigger to actually demo).
3. Cross-org isolation (Layer 1) — test this early and often, not at the end.
4. Layer 2 checks in the Action handler (already done — see `actionHandler.js`).
5. Frontend polish, scheduled trigger, db_event trigger — nice-to-haves if time remains.

## Final Task checklist

- [ ] Two orgs, two users, different roles — seed via SQL or the app
- [ ] Org A owner builds workflow: llm_call → conditional_branch → http_request (+ approval_gate)
- [ ] Trigger manually AND via `webhookTriggerRun` (curl or Postman with the trigger's secret)
- [ ] Approval_gate pauses, only owner/editor of Org A can approve
- [ ] Subscription shows live status with no refresh, including `paused`
- [ ] Log in as Org B user, confirm 403s / empty results even querying Org A's workflow_id directly
