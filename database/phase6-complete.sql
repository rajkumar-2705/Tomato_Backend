-- ==========================================
-- TOMATO LIVE PHASE 6 MIGRATION
-- Order status audit history (repeatable, non-destructive)
-- ==========================================

CREATE TABLE IF NOT EXISTS order_status_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    from_status order_status,
    to_status order_status NOT NULL,
    changed_by_user_id UUID REFERENCES users(id),
    changed_by_role user_role,
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_status_history_order
ON order_status_history (order_id, created_at);

-- Index for periodic expired-offer sweep in dispatch worker
CREATE INDEX IF NOT EXISTS idx_offers_pending_expires_at
ON rider_offers (expires_at)
WHERE status = 'PENDING';
