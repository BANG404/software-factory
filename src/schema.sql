CREATE TABLE IF NOT EXISTS review_configurations (
  revision bigint PRIMARY KEY,
  body jsonb NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS review_inbox (
  delivery_id text PRIMARY KEY,
  config_revision bigint NOT NULL REFERENCES review_configurations(revision),
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS review_jobs (
  id uuid PRIMARY KEY,
  repo_key text NOT NULL,
  job_key text NOT NULL,
  rule_id text NOT NULL,
  profile_id text NOT NULL,
  config_revision bigint NOT NULL REFERENCES review_configurations(revision),
  event jsonb,
  scheduled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'queued',
  due_at timestamptz NOT NULL DEFAULT now(),
  attempt integer NOT NULL DEFAULT 0,
  generation integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  target_sha text,
  evidence_at timestamptz,
  job_note text,
  report jsonb,
  digest text,
  issue_payload jsonb,
  UNIQUE (repo_key, job_key)
);

CREATE INDEX IF NOT EXISTS review_jobs_due ON review_jobs (due_at, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS review_jobs_created ON review_jobs (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS review_jobs_running_repository ON review_jobs (repo_key) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS review_decisions (
  job_id uuid NOT NULL REFERENCES review_jobs(id),
  digest text NOT NULL,
  actor text NOT NULL,
  decision text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, digest, actor)
);

CREATE TABLE IF NOT EXISTS review_outbox (
  job_id uuid PRIMARY KEY REFERENCES review_jobs(id),
  marker text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued',
  due_at timestamptz NOT NULL DEFAULT now(),
  generation integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  issue jsonb,
  note text
);

CREATE INDEX IF NOT EXISTS review_outbox_due ON review_outbox (due_at) WHERE status IN ('queued', 'reconcile');
