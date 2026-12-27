
-- ==========================================
-- TOMATO LIVE DATABASE SCHEMA
-- PostgreSQL
-- ==========================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. USER ROLES
CREATE TYPE user_role AS ENUM (
    'customer',
    'restaurant',
    'rider',
    'admin'
);

-- 2. ORDER STATUS
CREATE TYPE order_status AS ENUM (
    'PLACED',
    'ACCEPTED',
    'READY',
    'PICKED_UP',
    'DELIVERED',
    'CANCELLED'
);

-- 3. PAYMENT STATUS
CREATE TYPE payment_status AS ENUM (
    'PENDING',
    'SUCCESS',
    'FAILED',
    'REFUNDED'
);

-- 4. RIDER OFFER STATUS
CREATE TYPE offer_status AS ENUM (
    'PENDING',
    'ACCEPTED',
    'REJECTED',
    'EXPIRED',
    'CANCELLED'
);

-- ==========================================
-- USERS
-- ==========================================

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) NOT NULL,
    email VARCHAR(150) UNIQUE NOT NULL,
    phone VARCHAR(20) UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role user_role NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_users_role ON users(role);

-- ==========================================
-- RESTAURANTS
-- ==========================================

CREATE TABLE restaurants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID UNIQUE REFERENCES users(id),
    name VARCHAR(150) NOT NULL,
    address TEXT,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    is_open BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ==========================================
-- CUSTOMERS
-- ==========================================

CREATE TABLE customers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID UNIQUE NOT NULL REFERENCES users(id),
    address TEXT,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ==========================================
-- RIDERS
-- ==========================================

CREATE TABLE riders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID UNIQUE NOT NULL REFERENCES users(id),

    capacity INTEGER NOT NULL DEFAULT 2
        CHECK (capacity > 0),

    current_load INTEGER NOT NULL DEFAULT 0
        CHECK (current_load >= 0),

    is_available BOOLEAN DEFAULT TRUE,
    last_seen_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ DEFAULT NOW(),

    CHECK (current_load <= capacity)
);

CREATE INDEX idx_riders_available
ON riders(is_available);

-- ==========================================
-- ORDERS
-- ==========================================

CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    customer_id UUID NOT NULL REFERENCES customers(id),
    restaurant_id UUID NOT NULL REFERENCES restaurants(id),

    status order_status NOT NULL DEFAULT 'PLACED',

    total NUMERIC(12,2) NOT NULL
        CHECK (total >= 0),

    payment_status payment_status NOT NULL DEFAULT 'PENDING',

    idempotency_key VARCHAR(255) NOT NULL,

    delivery_latitude DOUBLE PRECISION,
    delivery_longitude DOUBLE PRECISION,

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    UNIQUE(customer_id, idempotency_key)
);

CREATE INDEX idx_orders_status ON orders(status);
CREATE INDEX idx_orders_customer ON orders(customer_id);
CREATE INDEX idx_orders_restaurant ON orders(restaurant_id);

-- ==========================================
-- ORDER ITEMS
-- ==========================================

CREATE TABLE order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    order_id UUID NOT NULL REFERENCES orders(id)
        ON DELETE CASCADE,

    item_name VARCHAR(150) NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price NUMERIC(12,2) NOT NULL
        CHECK (unit_price >= 0),

    subtotal NUMERIC(12,2) NOT NULL
        CHECK (subtotal >= 0)
);

CREATE INDEX idx_order_items_order
ON order_items(order_id);

-- ==========================================
-- RIDER OFFERS
-- ==========================================

CREATE TABLE rider_offers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    order_id UUID NOT NULL REFERENCES orders(id),
    rider_id UUID NOT NULL REFERENCES riders(id),

    status offer_status NOT NULL DEFAULT 'PENDING',

    expires_at TIMESTAMPTZ NOT NULL,

    created_at TIMESTAMPTZ DEFAULT NOW(),

    UNIQUE(order_id, rider_id)
);

CREATE INDEX idx_offers_rider_status
ON rider_offers(rider_id, status);

CREATE INDEX idx_offers_order_status
ON rider_offers(order_id, status);

-- Only one pending offer per order.
CREATE UNIQUE INDEX idx_one_pending_offer_per_order
ON rider_offers(order_id)
WHERE status = 'PENDING';

-- ==========================================
-- RIDER ASSIGNMENTS
-- ==========================================

CREATE TABLE rider_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    order_id UUID NOT NULL REFERENCES orders(id),
    rider_id UUID NOT NULL REFERENCES riders(id),

    assigned_at TIMESTAMPTZ DEFAULT NOW(),
    released_at TIMESTAMPTZ,

    UNIQUE(order_id, rider_id)
);

-- An order can have only one active assignment.
CREATE UNIQUE INDEX idx_one_active_assignment_per_order
ON rider_assignments(order_id)
WHERE released_at IS NULL;

CREATE INDEX idx_active_assignments_rider
ON rider_assignments(rider_id)
WHERE released_at IS NULL;

-- ==========================================
-- PAYMENTS
-- ==========================================

CREATE TABLE payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    order_id UUID UNIQUE NOT NULL REFERENCES orders(id),

    amount NUMERIC(12,2) NOT NULL
        CHECK (amount >= 0),

    status payment_status NOT NULL DEFAULT 'PENDING',

    provider_payment_id VARCHAR(255),

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ==========================================
-- WEBHOOK EVENTS
-- ==========================================

CREATE TABLE webhook_events (
    id VARCHAR(255) PRIMARY KEY,

    event_type VARCHAR(100) NOT NULL,

    processed_at TIMESTAMPTZ DEFAULT NOW()
);

-- ==========================================
-- DATABASE READY
-- ==========================================

