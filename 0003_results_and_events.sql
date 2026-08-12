-- ============================================================
-- Adds: workflow_results (for db_write), a sample watched table
-- for the db_event trigger, and indices to support them.
-- ============================================================

create table workflow_results (
  id uuid primary key default gen_random_uuid(),
  workflow_id uuid not null references workflows(id) on delete cascade,
  data jsonb not null,
  created_at timestamptz not null default now()
);

-- Sample table a db_event trigger watches. In the Final Task demo,
-- inserting a row here (e.g. "new lead captured") auto-starts a run.
create table incoming_events (
  id uuid primary key default gen_random_uuid(),
  workflow_id uuid not null references workflows(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
