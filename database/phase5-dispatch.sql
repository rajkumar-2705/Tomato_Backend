
CREATE TABLE IF NOT EXISTS outbox_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    event_key VARCHAR(200) NOT NULL UNIQUE,

    event_type VARCHAR(100) NOT NULL,

    aggregate_id UUID NOT NULL,

    payload JSONB NOT NULL DEFAULT '{}'::jsonb,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    processed_at TIMESTAMPTZ,

    attempts INTEGER NOT NULL DEFAULT 0,

    last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_unprocessed
ON outbox_events (created_at)
WHERE processed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_outbox_aggregate
ON outbox_events (aggregate_id);
