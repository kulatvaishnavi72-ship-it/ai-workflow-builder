-- ============================================================
-- AI Agent Workflow Builder — Initial schema
-- Run this against your nhost/Hasura Postgres instance.
-- ============================================================

create extension if not exists "pgcrypto";

-- ---------- enums ----------
create type org_role as enum ('owner', 'editor', 'viewer');
create type step_type as enum ('llm_call', 'http_request', 'db_write', 'notify', 'conditional_branch', 'approval_gate');
create type trigger_type as enum ('manual', 'webhook', 'scheduled', 'db_event');
create type run_status as enum ('pending', 'running', 'paused', 'completed', 'failed');
create type step_status as enum ('pending', 'running', 'paused', 'succeeded', 'failed');

-- ---------- organizations ----------
create table organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  quota_calls_allowed int not null default 100,
  quota_calls_used int not null default 0,
  quota_period_start timestamptz not null default now(),
  created_at timestamptz not null default now()
);

-- ---------- org_members ----------
-- Role lives HERE, not on the user, so every permission check
-- naturally scopes to (org_id, role) in one join.
create table org_members (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role org_role not null default 'viewer',
  created_at timestamptz not null default now(),
  unique (org_id, user_id)
);

-- ---------- workflows ----------
create table workflows (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

-- ---------- workflow_steps ----------
create table workflow_steps (
  id uuid primary key default gen_random_uuid(),
  workflow_id uuid not null references workflows(id) on delete cascade,
  step_order int not null,
  type step_type not null,
  config jsonb not null default '{}'::jsonb,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique (workflow_id, step_order)
);

-- ---------- workflow_triggers ----------
create table workflow_triggers (
  id uuid primary key default gen_random_uuid(),
  workflow_id uuid not null references workflows(id) on delete cascade,
  type trigger_type not null,
  config jsonb not null default '{}'::jsonb, -- e.g. {"secret": "..."} for webhook, {"cron": "*/5 * * * *"} for scheduled
  created_at timestamptz not null default now()
);

-- ---------- workflow_runs ----------
create table workflow_runs (
  id uuid primary key default gen_random_uuid(),
  workflow_id uuid not null references workflows(id) on delete cascade,
  status run_status not null default 'pending',
  triggered_by uuid references auth.users(id), -- null for webhook/scheduled/db_event
  trigger_type trigger_type not null default 'manual',
  started_at timestamptz not null default now(),
  ended_at timestamptz
);

-- ---------- step_runs ----------
create table step_runs (
  id uuid primary key default gen_random_uuid(),
  workflow_run_id uuid not null references workflow_runs(id) on delete cascade,
  workflow_step_id uuid not null references workflow_steps(id) on delete cascade,
  status step_status not null default 'pending',
  input jsonb,
  output jsonb,
  error text,
  attempt_count int not null default 0,
  approved_by uuid references auth.users(id),
  approved_at timestamptz,
  started_at timestamptz,
  ended_at timestamptz
);

-- helpful index for the subscription (filter by workflow_run_id, ordered)
create index idx_step_runs_run_id on step_runs (workflow_run_id, id);
create index idx_org_members_user on org_members (user_id);
create index idx_workflows_org on workflows (org_id);

-- ---------- aggregation: org usage view ----------
create view org_usage_this_month as
select
  o.id as org_id,
  o.quota_calls_allowed,
  o.quota_calls_used,
  count(wr.id) filter (where wr.started_at >= date_trunc('month', now())) as runs_this_month,
  avg(extract(epoch from (wr.ended_at - wr.started_at))) filter (where wr.ended_at is not null) as avg_run_duration_seconds
from organizations o
left join workflows w on w.org_id = o.id
left join workflow_runs wr on wr.workflow_id = w.id
group by o.id;
