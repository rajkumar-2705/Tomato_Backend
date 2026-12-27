const openApiSpec = {
    openapi: "3.0.3",
    info: {
        title: "Tomato Live API",
        version: "1.0.0",
        description: [
            "Real-time food-order management, asynchronous rider dispatch, and live delivery tracking backend.",
            "",
            "### Architecture Highlights",
            "- **PostgreSQL**: Authoritative source of truth for orders, payments, offers, assignments, rider capacity, and audit history.",
            "- **Redis**: High-frequency rider GPS storage (`riders:geo`), 60s location freshness TTL keys, Pub/Sub realtime events (`tomato:events`), and BullMQ queues.",
            "- **Transactional Outbox + BullMQ**: Marking an order `READY` writes an `outbox_events` row atomically; an independent outbox publisher enqueues dispatch jobs for the dispatch worker.",
            "",
            "### Payment Webhook Signature",
            "Header format: `X-Signature: t=<unix_seconds>,v1=<hex_signature>`",
            "Signature formula: `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, \"<timestamp>.<raw_request_body>\")` (5-minute timestamp tolerance, timing-safe comparison).",
            "",
            "### Live Order Tracking",
            "- **REST snapshot**: `GET /api/orders/:id/tracking`",
            "- **Server-Sent Events (SSE)**: `GET /api/orders/:id/tracking/stream` (events: `order:snapshot`, `order:status`, `order:assigned`, `rider:location`, `payment:updated`)",
            "- **Socket.IO**: Connect to the same host with `auth: { token: '<JWT>' }`, emit `order:join` with `<orderId>`, listen for `order:snapshot`, `order:status`, `order:assigned`, `rider:location`, `payment:updated`.",
            "",
            "### Known Limitation",
            "`POST /api/orders` currently accepts client-supplied `unit_price` because no authoritative restaurant menu/pricing table exists yet."
        ].join("\n")
    },
    servers: [
        { url: "/", description: "Current server" }
    ],
    components: {
        securitySchemes: {
            bearerAuth: {
                type: "http",
                scheme: "bearer",
                bearerFormat: "JWT"
            }
        },
        schemas: {
            ErrorResponse: {
                type: "object",
                properties: {
                    success: { type: "boolean", example: false },
                    error: {
                        type: "object",
                        properties: {
                            code: { type: "string", example: "VALIDATION_ERROR" },
                            message: { type: "string" },
                            details: { nullable: true }
                        }
                    }
                }
            },
            RegisterRequest: {
                type: "object",
                required: ["name", "email", "phone", "password"],
                properties: {
                    name: { type: "string", example: "Asha Kumar" },
                    email: { type: "string", format: "email", example: "asha@example.com" },
                    phone: { type: "string", example: "+919876543210" },
                    password: { type: "string", minLength: 8, example: "StrongPass123" }
                }
            },
            LoginRequest: {
                type: "object",
                required: ["email", "password"],
                properties: {
                    email: { type: "string", format: "email" },
                    password: { type: "string" }
                }
            },
            CreateOrderRequest: {
                type: "object",
                required: ["restaurant_id", "items", "delivery_latitude", "delivery_longitude"],
                properties: {
                    restaurant_id: { type: "string", format: "uuid" },
                    items: {
                        type: "array",
                        minItems: 1,
                        items: {
                            type: "object",
                            required: ["item_name", "quantity", "unit_price"],
                            properties: {
                                item_name: { type: "string", example: "Masala Dosa" },
                                quantity: { type: "integer", minimum: 1, example: 2 },
                                unit_price: { type: "number", minimum: 0, example: 160 }
                            }
                        }
                    },
                    delivery_latitude: { type: "number", minimum: -90, maximum: 90, example: 13.085 },
                    delivery_longitude: { type: "number", minimum: -180, maximum: 180, example: 80.2101 }
                }
            },
            UpdateOrderStatusRequest: {
                type: "object",
                required: ["status"],
                properties: {
                    status: {
                        type: "string",
                        enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]
                    },
                    note: { type: "string", maxLength: 500 }
                }
            },
            PaymentWebhookRequest: {
                type: "object",
                required: ["id", "type", "data"],
                properties: {
                    id: { type: "string", example: "evt_payment_001" },
                    type: { type: "string", enum: ["payment.succeeded"] },
                    data: {
                        type: "object",
                        required: ["order_id", "amount"],
                        properties: {
                            order_id: { type: "string", format: "uuid" },
                            amount: { type: "number", example: 320 }
                        }
                    }
                }
            },
            RiderLocationRequest: {
                type: "object",
                required: ["latitude", "longitude"],
                properties: {
                    latitude: { type: "number", minimum: -90, maximum: 90, example: 13.085 },
                    longitude: { type: "number", minimum: -180, maximum: 180, example: 80.2101 }
                }
            },
            EvalActorsRequest: {
                type: "object",
                required: ["near"],
                properties: {
                    riders: { type: "integer", default: 10, minimum: 0, maximum: 500 },
                    restaurants: { type: "integer", default: 2, minimum: 0, maximum: 100 },
                    customers: { type: "integer", default: 5, minimum: 0, maximum: 500 },
                    near: {
                        type: "object",
                        required: ["lat", "lng"],
                        properties: {
                            lat: { type: "number", example: 13.085 },
                            lng: { type: "number", example: 80.2101 }
                        }
                    },
                    rider_capacity: { type: "integer", default: 2, minimum: 1, maximum: 20 },
                    seed_rider_locations: { type: "boolean", default: true },
                    spread_km: { type: "number", default: 1.0, minimum: 0, maximum: 10 }
                }
            },
            SupportAskRequest: {
                type: "object",
                required: ["order_id", "question"],
                properties: {
                    order_id: { type: "string", format: "uuid" },
                    question: { type: "string", example: "Why is my order delayed?" }
                }
            }
        }
    },
    paths: {
        "/health": {
            get: {
                tags: ["System"],
                summary: "Health check for API, PostgreSQL, and Redis",
                responses: {
                    200: { description: "All services healthy" },
                    500: { description: "Dependency unavailable" }
                }
            }
        },
        "/api/auth/register": {
            post: {
                tags: ["Auth"],
                summary: "Register a new customer account",
                requestBody: {
                    required: true,
                    content: { "application/json": { schema: { $ref: "#/components/schemas/RegisterRequest" } } }
                },
                responses: {
                    201: { description: "Customer registered and JWT issued" },
                    400: { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
                    409: { description: "Email or phone already exists" }
                }
            }
        },
        "/api/auth/login": {
            post: {
                tags: ["Auth"],
                summary: "Login with email and password",
                requestBody: {
                    required: true,
                    content: { "application/json": { schema: { $ref: "#/components/schemas/LoginRequest" } } }
                },
                responses: {
                    200: { description: "Login successful and JWT issued" },
                    401: { description: "Invalid credentials" }
                }
            }
        },
        "/api/auth/me": {
            get: {
                tags: ["Auth"],
                summary: "Get the currently authenticated user profile",
                security: [{ bearerAuth: [] }],
                responses: {
                    200: { description: "User profile returned" },
                    401: { description: "Missing or invalid JWT" }
                }
            }
        },
        "/api/orders": {
            post: {
                tags: ["Orders"],
                summary: "Create a new order (customer only, idempotent)",
                security: [{ bearerAuth: [] }],
                parameters: [
                    {
                        name: "Idempotency-Key",
                        in: "header",
                        required: true,
                        schema: { type: "string", minLength: 8, maxLength: 128 },
                        description: "Unique per-customer key preventing duplicate orders on retry."
                    }
                ],
                requestBody: {
                    required: true,
                    content: { "application/json": { schema: { $ref: "#/components/schemas/CreateOrderRequest" } } }
                },
                responses: {
                    201: { description: "Order created (payment PENDING)" },
                    200: { description: "Existing order returned for duplicate Idempotency-Key" },
                    400: { description: "Validation error or missing Idempotency-Key" },
                    403: { description: "Requires customer role" },
                    404: { description: "Restaurant unavailable" }
                }
            }
        },
        "/api/orders/{id}": {
            get: {
                tags: ["Orders"],
                summary: "Retrieve an order with items, assigned rider, and audit history",
                security: [{ bearerAuth: [] }],
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
                responses: {
                    200: { description: "Order returned" },
                    403: { description: "Not authorized for this order" },
                    404: { description: "Order not found" }
                }
            }
        },
        "/api/orders/{id}/status": {
            post: {
                tags: ["Orders"],
                summary: "Transition order status according to role and state machine",
                description: [
                    "- **Restaurant**: `PLACED → ACCEPTED` (requires payment SUCCESS), `ACCEPTED → READY` (writes transactional outbox event), `PLACED|ACCEPTED|READY → CANCELLED`.",
                    "- **Assigned Rider**: `READY → PICKED_UP`, `PICKED_UP → DELIVERED` (releases assignment and capacity).",
                    "- **Customer**: `PLACED|ACCEPTED → CANCELLED`.",
                    "- **Admin**: `PLACED|ACCEPTED|READY|PICKED_UP → CANCELLED`."
                ].join("\n"),
                security: [{ bearerAuth: [] }],
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
                requestBody: {
                    required: true,
                    content: { "application/json": { schema: { $ref: "#/components/schemas/UpdateOrderStatusRequest" } } }
                },
                responses: {
                    200: { description: "Status updated (or already at target status)" },
                    403: { description: "Role or ownership violation" },
                    404: { description: "Order not found" },
                    409: { description: "Invalid transition or payment not confirmed" }
                }
            }
        },
        "/api/orders/{id}/tracking": {
            get: {
                tags: ["Tracking"],
                summary: "Get live order tracking snapshot (status, rider, GPS, approximate ETA)",
                security: [{ bearerAuth: [] }],
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
                responses: {
                    200: { description: "Tracking snapshot returned" },
                    403: { description: "Not authorized to track this order" },
                    404: { description: "Order not found" }
                }
            }
        },
        "/api/orders/{id}/tracking/stream": {
            get: {
                tags: ["Tracking"],
                summary: "Subscribe to real-time order updates via Server-Sent Events (SSE)",
                security: [{ bearerAuth: [] }],
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
                responses: {
                    200: {
                        description: "text/event-stream emitting order:snapshot, order:status, order:assigned, rider:location, payment:updated",
                        content: { "text/event-stream": { schema: { type: "string" } } }
                    },
                    403: { description: "Not authorized to track this order" },
                    404: { description: "Order not found" }
                }
            }
        },
        "/api/payments/webhook": {
            post: {
                tags: ["Payments"],
                summary: "Signed payment confirmation webhook (HMAC-SHA256)",
                parameters: [
                    {
                        name: "X-Signature",
                        in: "header",
                        required: true,
                        schema: { type: "string", example: "t=1730000000,v1=<64-hex>" },
                        description: "HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, '<t>.<raw_body>')"
                    }
                ],
                requestBody: {
                    required: true,
                    content: { "application/json": { schema: { $ref: "#/components/schemas/PaymentWebhookRequest" } } }
                },
                responses: {
                    200: { description: "Payment confirmed or duplicate event ignored idempotently" },
                    400: { description: "Invalid webhook body" },
                    401: { description: "Invalid or expired signature" },
                    404: { description: "Payment record not found" },
                    409: { description: "Amount mismatch or refunded payment" }
                }
            }
        },
        "/api/riders/{id}/location": {
            post: {
                tags: ["Riders"],
                summary: "Update rider GPS location (Redis GEO + 60s TTL + throttled DB heartbeat)",
                security: [{ bearerAuth: [] }],
                parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
                requestBody: {
                    required: true,
                    content: { "application/json": { schema: { $ref: "#/components/schemas/RiderLocationRequest" } } }
                },
                responses: {
                    200: { description: "Location updated" },
                    403: { description: "Rider does not own this profile" },
                    404: { description: "Rider not found" }
                }
            }
        },
        "/api/riders/{id}/offers": {
            get: {
                tags: ["Riders"],
                summary: "List offers sent to a rider (rider owner or admin)",
                security: [{ bearerAuth: [] }],
                parameters: [
                    { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
                    {
                        name: "status",
                        in: "query",
                        required: false,
                        schema: { type: "string", enum: ["PENDING", "ACCEPTED", "REJECTED", "EXPIRED", "CANCELLED"] }
                    }
                ],
                responses: {
                    200: { description: "List of rider offers" },
                    403: { description: "Forbidden" },
                    404: { description: "Rider not found" }
                }
            }
        },
        "/api/riders/{id}/offers/{offerId}/accept": {
            post: {
                tags: ["Riders"],
                summary: "Atomically accept a pending offer and assign the order",
                security: [{ bearerAuth: [] }],
                parameters: [
                    { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
                    { name: "offerId", in: "path", required: true, schema: { type: "string", format: "uuid" } }
                ],
                responses: {
                    200: { description: "Offer accepted and order assigned" },
                    403: { description: "Offer or rider belongs to another user" },
                    404: { description: "Offer or rider not found" },
                    409: { description: "Already accepted, rejected, cancelled, order already assigned, or rider capacity exceeded" },
                    410: { description: "Offer expired" }
                }
            }
        },
        "/api/riders/{id}/offers/{offerId}/reject": {
            post: {
                tags: ["Riders"],
                summary: "Reject a pending offer and trigger immediate redispatch",
                security: [{ bearerAuth: [] }],
                parameters: [
                    { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
                    { name: "offerId", in: "path", required: true, schema: { type: "string", format: "uuid" } }
                ],
                responses: {
                    200: { description: "Offer rejected and redispatch enqueued" },
                    403: { description: "Forbidden" },
                    404: { description: "Offer or rider not found" },
                    409: { description: "Offer cannot be rejected in its current state" },
                    410: { description: "Offer already expired" }
                }
            }
        },
        "/api/eval/actors": {
            post: {
                tags: ["Evaluation"],
                summary: "Create evaluation customers, restaurants, and riders with JWTs (requires EVAL_ENABLED=true)",
                requestBody: {
                    required: true,
                    content: { "application/json": { schema: { $ref: "#/components/schemas/EvalActorsRequest" } } }
                },
                responses: {
                    201: { description: "Actors created and tokens returned" },
                    400: { description: "Validation error" },
                    403: { description: "EVAL_DISABLED" }
                }
            }
        },
        "/api/support/ask": {
            post: {
                tags: ["Support"],
                summary: "Data-grounded order status and delay explanation",
                security: [{ bearerAuth: [] }],
                requestBody: {
                    required: true,
                    content: { "application/json": { schema: { $ref: "#/components/schemas/SupportAskRequest" } } }
                },
                responses: {
                    200: { description: "Grounded explanation and delay classification returned" },
                    403: { description: "Not authorized to query this order" },
                    404: { description: "Order not found" }
                }
            }
        }
    }
};

export default openApiSpec;
