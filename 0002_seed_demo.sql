-- ============================================================
-- Demo seed for the Final Task scenario.
-- 1. Sign up 3 users via the nhost app first (or Hasura console ->
--    auth.users), then copy their ids in below.
-- 2. Run this to create two orgs and wire up membership.
-- ============================================================

-- Replace these with real auth.users.id values after signup:
-- orgA owner:  'REPLACE_ORGA_OWNER_ID'
-- orgA editor: 'REPLACE_ORGA_EDITOR_ID'
-- orgB user:   'REPLACE_ORGB_USER_ID'

insert into organizations (id, name, quota_calls_allowed) values
  ('11111111-1111-1111-1111-111111111111', 'Org A', 100),
  ('22222222-2222-2222-2222-222222222222', 'Org B', 100);

insert into org_members (org_id, user_id, role) values
  ('11111111-1111-1111-1111-111111111111', 'REPLACE_ORGA_OWNER_ID', 'owner'),
  ('11111111-1111-1111-1111-111111111111', 'REPLACE_ORGA_EDITOR_ID', 'editor'),
  ('22222222-2222-2222-2222-222222222222', 'REPLACE_ORGB_USER_ID', 'owner');

insert into workflows (id, org_id, name, created_by) values
  ('33333333-3333-3333-3333-333333333333', '11111111-1111-1111-1111-111111111111', 'Demo Workflow', 'REPLACE_ORGA_OWNER_ID');

-- Order matters: conditional_branch reads the IMMEDIATELY preceding step's
-- output, so it sits right after llm_call. If sentiment is NOT positive,
-- skip_if_false: 2 skips both http_request and approval_gate entirely —
-- this is what makes the conditional actually change execution, not just
-- annotate it. Change the llm_call prompt to a negative example to demo
-- the skip path.
insert into workflow_steps (workflow_id, step_order, type, config, created_by) values
  ('33333333-3333-3333-3333-333333333333', 1, 'llm_call', '{"prompt": "Classify the sentiment of: I love this product! Respond with JSON {\"sentiment\": \"positive\"} or {\"sentiment\": \"negative\"}."}', 'REPLACE_ORGA_OWNER_ID'),
  ('33333333-3333-3333-3333-333333333333', 2, 'conditional_branch', '{"condition": {"field": "sentiment", "equals": "positive"}, "skip_if_false": 2}', 'REPLACE_ORGA_OWNER_ID'),
  ('33333333-3333-3333-3333-333333333333', 3, 'http_request', '{"url": "https://httpbin.org/get", "method": "GET"}', 'REPLACE_ORGA_OWNER_ID'),
  ('33333333-3333-3333-3333-333333333333', 4, 'approval_gate', '{}', 'REPLACE_ORGA_OWNER_ID');

insert into workflow_triggers (workflow_id, type, config) values
  ('33333333-3333-3333-3333-333333333333', 'manual', '{}'),
  ('33333333-3333-3333-3333-333333333333', 'webhook', '{"secret": "demo-secret-123"}');

-- Test the webhook trigger with:
-- curl -X POST <ACTION_BASE_URL>/actions/webhookTriggerRun \
--   -H "Content-Type: application/json" \
--   -d '{"input": {"workflow_id": "33333333-3333-3333-3333-333333333333", "secret": "demo-secret-123"}}'
