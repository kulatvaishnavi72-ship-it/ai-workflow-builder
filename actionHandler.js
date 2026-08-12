// ============================================================
// Action handler for triggerWorkflowRun / approveStep / webhookTriggerRun
//
// Deploy this as an nhost Serverless Function (functions/actions.js)
// or as a standalone Express server — both work, since it's just an
// HTTP endpoint Hasura POSTs to.
//
// ENV VARS REQUIRED:
//   HASURA_GRAPHQL_ENDPOINT   e.g. https://<subdomain>.hasura.<region>.nhost.run/v1/graphql
//   HASURA_ADMIN_SECRET       admin secret — this handler writes as admin,
//                             because it needs to bypass row permissions
//                             after it has done its OWN authorization checks.
//   LLM_API_KEY               e.g. Groq/OpenRouter key (optional — falls back to stub)
// ============================================================

const express = require("express");
const fetch = require("node-fetch");

const app = express();
app.use(express.json());

// Hasura POSTs Action calls as { input: {...}, session_variables: {...} }.
// Normalize so handlers can read req.input / req.sessionVars either way
// (works whether forward_client_headers is on or off).
app.use((req, _res, next) => {
  req.input = req.body?.input || {};
  req.sessionVars = req.body?.session_variables || {};
  next();
});

const HASURA_URL = process.env.HASURA_GRAPHQL_ENDPOINT;
const ADMIN_SECRET = process.env.HASURA_ADMIN_SECRET;

// ---------- low-level GraphQL helper (admin role) ----------
async function gql(query, variables) {
  const res = await fetch(HASURA_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hasura-admin-secret": ADMIN_SECRET,
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

// ---------- auth helpers ----------
// Pulls the caller's user id from Hasura session variables (present on
// every Action call regardless of forward_client_headers).
function getUserId(req) {
  return req.sessionVars["x-hasura-user-id"];
}

async function getRoleInOrg(userId, orgId) {
  const data = await gql(
    `query($userId: uuid!, $orgId: uuid!) {
      org_members(where: {user_id: {_eq: $userId}, org_id: {_eq: $orgId}}) { role }
    }`,
    { userId, orgId }
  );
  return data.org_members[0]?.role ?? null;
}

// ============================================================
// Shared execution engine — used by BOTH triggerWorkflowRun (fresh
// start) and approveStep (resume after a pause). This is what keeps
// "pause here, resume later" from being two different code paths
// that could drift out of sync.
// ============================================================
async function executeFrom(workflowRunId, workflowId, startAfterStepOrder /* null = start from beginning */) {
  const wfData = await gql(
    `query($id: uuid!) {
      workflow_steps(where: {workflow_id: {_eq: $id}}, order_by: {step_order: asc}) {
        id step_order type config
      }
    }`,
    { id: workflowId }
  );
  const steps = wfData.workflow_steps.filter(
    (s) => startAfterStepOrder === null || s.step_order > startAfterStepOrder
  );

  let previousOutput = null;
  let i = 0;

  // On resume (after an approval), pull the output of the last step that
  // actually completed before the pause. Without this, a step after the
  // approval_gate that reads previousOutput (an http_request body, another
  // conditional_branch, etc.) would incorrectly see null instead of what
  // the workflow already produced.
  if (startAfterStepOrder !== null) {
    const prev = await gql(
      `query($runId: uuid!, $order: Int!) {
        step_runs(
          where: {
            workflow_run_id: { _eq: $runId }
            status: { _eq: succeeded }
            workflow_step: { step_order: { _lt: $order } }
          }
          order_by: { workflow_step: { step_order: desc } }
          limit: 1
        ) {
          output
          workflow_step { step_order type }
        }
      }`,
      { runId: workflowRunId, order: startAfterStepOrder }
    );
    previousOutput = prev.step_runs?.[0]?.output ?? null;
  }

  while (i < steps.length) {
    const step = steps[i];

    const stepRun = await gql(
      `mutation($runId: uuid!, $stepId: uuid!) {
        insert_step_runs_one(object: {workflow_run_id: $runId, workflow_step_id: $stepId, status: running, started_at: "now()"}) { id }
      }`,
      { runId: workflowRunId, stepId: step.id }
    );
    const stepRunId = stepRun.insert_step_runs_one.id;

    if (step.type === "approval_gate") {
      // Pause here. Do NOT continue the loop. Caller (a human, via
      // approveStep) has to explicitly resume execution.
      await gql(
        `mutation($id: uuid!) { update_step_runs_by_pk(pk_columns: {id: $id}, _set: {status: paused}) { id } }`,
        { id: stepRunId }
      );
      await gql(
        `mutation($id: uuid!) { update_workflow_runs_by_pk(pk_columns: {id: $id}, _set: {status: paused}) { id } }`,
        { id: workflowRunId }
      );
      return { status: "paused", pausedAtStepOrder: step.step_order };
    }

    const result = await runStepWithRetry(step, previousOutput, workflowId);

    await gql(
      `mutation($id: uuid!, $status: step_status!, $output: jsonb, $error: String, $attempts: Int!) {
        update_step_runs_by_pk(pk_columns: {id: $id}, _set: {status: $status, output: $output, error: $error, attempt_count: $attempts, ended_at: "now()"}) { id }
      }`,
      { id: stepRunId, status: result.ok ? "succeeded" : "failed", output: result.output ?? null, error: result.error ?? null, attempts: result.attempts }
    );

    if (!result.ok) {
      await gql(
        `mutation($id: uuid!) { update_workflow_runs_by_pk(pk_columns: {id: $id}, _set: {status: failed, ended_at: "now()"}) { id } }`,
        { id: workflowRunId }
      );
      return { status: "failed", failedAtStepOrder: step.step_order };
    }

    previousOutput = result.output;

    // ---- conditional_branch actually changes control flow here ----
    // If the branch was false and this step's config asks to skip ahead,
    // advance the index past N subsequent steps instead of just recording
    // the branch in output and running everything anyway.
    if (step.type === "conditional_branch" && result.output.branchTaken === "false_branch") {
      const skipCount = step.config.skip_if_false ?? 0;
      i += 1 + skipCount; // skip the N steps right after the conditional
      continue;
    }

    i += 1;
  }

  await gql(
    `mutation($id: uuid!) { update_workflow_runs_by_pk(pk_columns: {id: $id}, _set: {status: completed, ended_at: "now()"}) { id } }`,
    { id: workflowRunId }
  );
  return { status: "completed" };
}

// ---------- per-step execution with 1 retry ----------
async function runStepWithRetry(step, previousOutput, workflowId) {
  const maxAttempts = 2; // 1 try + 1 retry
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const output = await runStep(step, previousOutput, workflowId);
      return { ok: true, output, attempts: attempt };
    } catch (err) {
      lastError = err.message;
      if (attempt < maxAttempts) await new Promise((r) => setTimeout(r, 500 * attempt)); // backoff
    }
  }
  return { ok: false, error: lastError, attempts: maxAttempts };
}

async function runStep(step, previousOutput, workflowId) {
  switch (step.type) {
    case "llm_call": {
      const result = await callLLM(step.config.prompt || "Say hello in 5 words.");
      // If the prompt asked for JSON (as our demo sentiment step does),
      // parse it so a later conditional_branch can read a field off it.
      // Falls back to the raw text output if parsing fails.
      try {
        const parsed = JSON.parse(result.text.match(/\{[\s\S]*\}/)?.[0] ?? "");
        return { ...result, ...parsed };
      } catch {
        return result;
      }
    }

    case "http_request":
      return await callHttp(step.config);

    case "db_write":
      return await gql(
        `mutation($wf: uuid!, $data: jsonb!) {
          insert_workflow_results_one(object: {workflow_id: $wf, data: $data}) { id }
        }`,
        { wf: workflowId, data: previousOutput || {} }
      );

    case "notify":
      // Implemented as an Event Trigger in production (Hasura event trigger
      // on step_runs insert where type=notify -> webhook to Slack). Here we
      // just simulate the outbound call so the step still produces output.
      return { notified: true, channel: step.config.channel || "slack", message: step.config.message };

    case "conditional_branch": {
      const condition = step.config.condition; // e.g. {"field": "sentiment", "equals": "positive"}
      const value = previousOutput?.[condition?.field];
      const branchTaken = value === condition?.equals ? "true_branch" : "false_branch";
      return { branchTaken, evaluatedValue: value };
    }

    default:
      throw new Error(`Unknown step type: ${step.type}`);
  }
}

async function callLLM(prompt) {
  if (!process.env.LLM_API_KEY) {
    // disclosed stub with artificial delay, per assignment allowance
    await new Promise((r) => setTimeout(r, 800));
    return { text: `[stubbed LLM output for prompt: "${prompt}"]`, stub: true };
  }
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.LLM_API_KEY}` },
    body: JSON.stringify({ model: "llama-3.1-8b-instant", messages: [{ role: "user", content: prompt }] }),
  });
  if (!res.ok) throw new Error(`LLM API error: ${res.status}`);
  const json = await res.json();
  return { text: json.choices[0].message.content };
}

async function callHttp(config) {
  const res = await fetch(config.url, {
    method: config.method || "GET",
    headers: config.headers || {},
    body: config.body ? JSON.stringify(config.body) : undefined,
  });
  if (!res.ok) throw new Error(`HTTP request failed: ${res.status}`);
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ============================================================
// Action: triggerWorkflowRun
// ============================================================
app.post("/actions/triggerWorkflowRun", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { workflow_id } = req.input;

    const wf = await gql(
      `query($id: uuid!) { workflows_by_pk(id: $id) { id org_id } }`,
      { id: workflow_id }
    );
    if (!wf.workflows_by_pk) return res.status(404).json({ message: "workflow not found" });
    const orgId = wf.workflows_by_pk.org_id;

    // ---- Layer 1: role + org scoping ----
    const role = await getRoleInOrg(userId, orgId);
    if (!role || role === "viewer") {
      return res.status(403).json({ message: "only owner/editor can trigger a run" });
    }

    // ---- quota check ----
    const org = await gql(
      `query($id: uuid!) { organizations_by_pk(id: $id) { quota_calls_used quota_calls_allowed } }`,
      { id: orgId }
    );
    if (org.organizations_by_pk.quota_calls_used >= org.organizations_by_pk.quota_calls_allowed) {
      return res.status(429).json({ message: "org quota exhausted" });
    }

    const runInsert = await gql(
      `mutation($wf: uuid!, $by: uuid!) {
        insert_workflow_runs_one(object: {workflow_id: $wf, status: running, triggered_by: $by, trigger_type: manual}) { id }
      }`,
      { wf: workflow_id, by: userId }
    );
    const workflowRunId = runInsert.insert_workflow_runs_one.id;

    const result = await executeFrom(workflowRunId, workflow_id, null);

    if (result.status === "completed") {
      await gql(
        `mutation($id: uuid!) { update_organizations_by_pk(pk_columns: {id: $id}, _inc: {quota_calls_used: 1}) { id } }`,
        { id: orgId }
      );
    }

    res.json({ workflow_run_id: workflowRunId, status: result.status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

// ============================================================
// Action: approveStep — resumes a paused run
// ============================================================
app.post("/actions/approveStep", async (req, res) => {
  try {
    const userId = getUserId(req);
    const { step_run_id } = req.input;

    const data = await gql(
      `query($id: uuid!) {
        step_runs_by_pk(id: $id) {
          id status
          workflow_step { id type step_order }
          workflow_run { id workflow_id workflow { org_id } }
        }
      }`,
      { id: step_run_id }
    );
    const stepRun = data.step_runs_by_pk;
    if (!stepRun) return res.status(404).json({ message: "step run not found" });
    if (stepRun.status !== "paused") return res.status(400).json({ message: "step is not awaiting approval" });
    // Guard against approveStep being called on some other paused-looking
    // row — only an actual approval_gate step can be resumed this way.
    if (stepRun.workflow_step.type !== "approval_gate") {
      return res.status(400).json({ message: "step is not an approval gate" });
    }

    const orgId = stepRun.workflow_run.workflow.org_id;

    // ---- Layer 2: this is exactly the check the assignment calls out —
    // it CANNOT be a database permission because it happens mid-execution,
    // gating whether we resume a background process, not a row read/write. ----
    const role = await getRoleInOrg(userId, orgId);
    if (!role || role === "viewer") {
      return res.status(403).json({ message: "only owner/editor in this org can approve" });
    }

    await gql(
      `mutation($id: uuid!, $by: uuid!) {
        update_step_runs_by_pk(pk_columns: {id: $id}, _set: {status: succeeded, approved_by: $by, approved_at: "now()", ended_at: "now()"}) { id }
      }`,
      { id: step_run_id, by: userId }
    );
    await gql(
      `mutation($id: uuid!) { update_workflow_runs_by_pk(pk_columns: {id: $id}, _set: {status: running}) { id } }`,
      { id: stepRun.workflow_run.id }
    );

    const result = await executeFrom(
      stepRun.workflow_run.id,
      stepRun.workflow_run.workflow_id,
      stepRun.workflow_step.step_order
    );

    if (result.status === "completed") {
      await gql(
        `mutation($id: uuid!) { update_organizations_by_pk(pk_columns: {id: $id}, _inc: {quota_calls_used: 1}) { id } }`,
        { id: orgId }
      );
    }

    res.json({ workflow_run_id: stepRun.workflow_run.id, status: result.status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

// ============================================================
// Action: webhookTriggerRun — public endpoint, auth via shared secret
// stored on workflow_triggers.config, NOT a user session. This is the
// "trigger beyond manual" requirement.
// ============================================================
app.post("/actions/webhookTriggerRun", async (req, res) => {
  try {
    const { workflow_id, secret } = req.input;

    const trigger = await gql(
      `query($wf: uuid!) {
        workflow_triggers(where: {workflow_id: {_eq: $wf}, type: {_eq: webhook}}) { config }
      }`,
      { wf: workflow_id }
    );
    const configured = trigger.workflow_triggers[0];
    if (!configured || configured.config.secret !== secret) {
      return res.status(403).json({ message: "invalid webhook secret" });
    }

    const wf = await gql(`query($id: uuid!) { workflows_by_pk(id: $id) { org_id } }`, { id: workflow_id });
    const orgId = wf.workflows_by_pk.org_id;

    const org = await gql(
      `query($id: uuid!) { organizations_by_pk(id: $id) { quota_calls_used quota_calls_allowed } }`,
      { id: orgId }
    );
    if (org.organizations_by_pk.quota_calls_used >= org.organizations_by_pk.quota_calls_allowed) {
      return res.status(429).json({ message: "org quota exhausted" });
    }

    const runInsert = await gql(
      `mutation($wf: uuid!) {
        insert_workflow_runs_one(object: {workflow_id: $wf, status: running, trigger_type: webhook}) { id }
      }`,
      { wf: workflow_id }
    );
    const workflowRunId = runInsert.insert_workflow_runs_one.id;
    const result = await executeFrom(workflowRunId, workflow_id, null);

    if (result.status === "completed") {
      await gql(
        `mutation($id: uuid!) { update_organizations_by_pk(pk_columns: {id: $id}, _inc: {quota_calls_used: 1}) { id } }`,
        { id: orgId }
      );
    }

    res.json({ workflow_run_id: workflowRunId, status: result.status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

const PORT = process.env.PORT || 4000;

// ============================================================
// Event Trigger handlers (fired by Hasura on row inserts, per
// hasura/metadata/event_triggers.yaml). These are separate from
// the /actions/* routes: Actions are synchronous, user-initiated
// GraphQL calls; Event Triggers are async, DB-initiated webhooks.
// ============================================================

function checkEventSecret(req, res) {
  if (req.headers["x-event-secret"] !== process.env.EVENT_TRIGGER_SECRET) {
    res.status(403).json({ message: "bad event secret" });
    return false;
  }
  return true;
}

// db_event trigger: a row lands in incoming_events -> auto-start a run.
app.post("/events/onIncomingEvent", async (req, res) => {
  if (!checkEventSecret(req, res)) return;
  try {
    const row = req.body.event.data.new; // Hasura event trigger payload shape
    const workflowId = row.workflow_id;

    const wf = await gql(`query($id: uuid!) { workflows_by_pk(id: $id) { org_id } }`, { id: workflowId });
    const orgId = wf.workflows_by_pk.org_id;

    const org = await gql(
      `query($id: uuid!) { organizations_by_pk(id: $id) { quota_calls_used quota_calls_allowed } }`,
      { id: orgId }
    );
    if (org.organizations_by_pk.quota_calls_used >= org.organizations_by_pk.quota_calls_allowed) {
      return res.status(200).json({ skipped: "quota exhausted" }); // ack the event, don't retry forever
    }

    const runInsert = await gql(
      `mutation($wf: uuid!) {
        insert_workflow_runs_one(object: {workflow_id: $wf, status: running, trigger_type: db_event}) { id }
      }`,
      { wf: workflowId }
    );
    const workflowRunId = runInsert.insert_workflow_runs_one.id;
    const result = await executeFrom(workflowRunId, workflowId, null);

    if (result.status === "completed") {
      await gql(
        `mutation($id: uuid!) { update_organizations_by_pk(pk_columns: {id: $id}, _inc: {quota_calls_used: 1}) { id } }`,
        { id: orgId }
      );
    }
    res.json({ workflow_run_id: workflowRunId, status: result.status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

// notify step: fires on any step_runs insert, only acts on notify-type steps.
app.post("/events/onNotifyDispatch", async (req, res) => {
  if (!checkEventSecret(req, res)) return;
  try {
    const row = req.body.event.data.new;
    const data = await gql(
      `query($id: uuid!) { workflow_steps_by_pk(id: $id) { type config } }`,
      { id: row.workflow_step_id }
    );
    const step = data.workflow_steps_by_pk;
    if (step?.type !== "notify") return res.json({ skipped: true });

    if (process.env.SLACK_WEBHOOK_URL) {
      await fetch(process.env.SLACK_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: step.config.message || "Workflow step reached." }),
      });
    }
    res.json({ dispatched: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

// scheduled trigger: called by functions/scheduled/run.js (cron) when a
// workflow_triggers row of type "scheduled" is due.
app.post("/events/onSchedule", async (req, res) => {
  if (!checkEventSecret(req, res)) return;
  try {
    const { workflow_id } = req.body;
    const wf = await gql(`query($id: uuid!) { workflows_by_pk(id: $id) { org_id } }`, { id: workflow_id });
    const orgId = wf.workflows_by_pk.org_id;

    const org = await gql(
      `query($id: uuid!) { organizations_by_pk(id: $id) { quota_calls_used quota_calls_allowed } }`,
      { id: orgId }
    );
    if (org.organizations_by_pk.quota_calls_used >= org.organizations_by_pk.quota_calls_allowed) {
      return res.status(200).json({ skipped: "quota exhausted" });
    }

    const runInsert = await gql(
      `mutation($wf: uuid!) {
        insert_workflow_runs_one(object: {workflow_id: $wf, status: running, trigger_type: scheduled}) { id }
      }`,
      { wf: workflow_id }
    );
    const workflowRunId = runInsert.insert_workflow_runs_one.id;
    const result = await executeFrom(workflowRunId, workflow_id, null);

    if (result.status === "completed") {
      await gql(
        `mutation($id: uuid!) { update_organizations_by_pk(pk_columns: {id: $id}, _inc: {quota_calls_used: 1}) { id } }`,
        { id: orgId }
      );
    }
    res.json({ workflow_run_id: workflowRunId, status: result.status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

app.listen(PORT, () => console.log(`Action handler listening on :${PORT}`));

module.exports = app;
