# Twiggy Genie — Architecture & Design

This document captures the system architecture, data model, safety boundaries, and core engineering tradeoffs behind **Twiggy Genie**.

---

## 1. High-Level System Architecture

One core commerce & guardrail engine serves two thin interfaces:
1. **REST API (`/api/*`)** — auth, profile, live cart panel, SSE order status stream, and `POST /api/eval/token`.
2. **Remote Streamable HTTP MCP Server (`/mcp`)** — 8 typed Zod-validated tools authenticated per user via `Authorization: Bearer <token>`.

The **Genie Web Agent** never accesses the database directly; it connects to `/mcp` using the official MCP SDK client — the exact same path used by Claude Desktop, Cursor, MCP Inspector, and automated grading harnesses.

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        UI["Genie Web UI (Chat + Tool Trace + Live Cart + Tracker)"]
        EXT["External MCP Clients (Claude / Cursor / Grader)"]
    end

    subgraph Agent["Genie Agent (OpenAI-compat / Nebius)"]
        LOOP["runGenieTurn() Tool Loop + SSE Stream"]
    end

    subgraph MCP["Remote MCP Server (/mcp)"]
        AUTH["HTTP Bearer Auth Middleware (every request)"]
        TOOLS["8 Typed Zod Tools"]
    end

    subgraph Core["Commerce Core + Deterministic Guardrails"]
        GUARD["checkDishSafety() + Injection Sanitizer"]
        ORD["Atomic Confirmation & Order Engine"]
        SIM["Stateless Order Status Simulator"]
        DB[("SQLite / PostgreSQL (Prisma)")]
    end

    UI -->|"POST /api/chat/stream"| LOOP
    LOOP -->|"MCP Streamable HTTP + Bearer"| AUTH
    EXT -->|"MCP Streamable HTTP + Bearer"| AUTH
    UI -->|"REST /api/* + SSE /orders/:id/stream"| Core
    AUTH --> TOOLS
    TOOLS --> GUARD
    GUARD --> ORD
    ORD --> DB
    SIM --> DB
```

---

## 2. Per-Request MCP Authentication Flow

Streamable HTTP MCP is request-based (`POST /mcp` carrying JSON-RPC 2.0 payloads). Auth is verified **at the HTTP edge on every incoming request**, never trusted once at handshake time and never re-parsed inside tool handlers.

```mermaid
sequenceDiagram
    participant C as Client / Grader
    participant MW as requireAuth Middleware
    participant DB as ApiToken / User Tables
    participant T as MCP Tool Handler

    C->>MW: POST /mcp (Authorization: Bearer tg_...)
    MW->>DB: Lookup SHA-256(token), check revokedAt & expiresAt
    alt Invalid, revoked, or expired
        MW-->>C: 401 Unauthorized
    end
    MW->>T: Invoke stateless McpServer scoped to req.user
    Note over T: Never accepts user_id or delivery_address overrides from args.
    T->>DB: Execute guardrails + user-scoped queries
    T-->>C: Typed JSON result or structured DomainError
```

- Raw bearer tokens are **never stored** — only their SHA-256 digest (`ApiToken.tokenHash`).
- A single user can hold multiple active expiring session tokens (e.g., browser + Claude Desktop).

---

## 3. Core Entity-Relationship Model

- `USERS` `1 : N` `API_TOKENS` — multi-device expiring sessions.
- `RESTAURANTS` `1 : N` `DISHES` — immutable IDs `R001`–`R120` and `D0001`–`D3000`.
- `USERS` `1 : 0..1` `CARTS` — one active single-restaurant cart per user (`userId UNIQUE`).
- `CARTS` `1 : N` `CART_ITEMS` `N : 1` `DISHES`.
- `USERS` `1 : N` `CONFIRMATIONS` `1 : 0..1` `ORDERS` — DB-level `UNIQUE` on `Order.confirmationId` guarantees double-order prevention.
- `ORDERS` `1 : N` `ORDER_ITEMS` — frozen receipt snapshots (`dishName`, `unitPrice`, `deliveryAddress`).

---

## 4. Confirmation State Machine (`preview_order` → `place_order`)

```mermaid
stateDiagram-v2
    [*] --> PENDING: preview_order() passes all guardrails
    PENDING --> INVALIDATED: cart edited (hash mismatch) or newer preview created
    PENDING --> EXPIRED: now() > expires_at (5 min TTL)
    PENDING --> USED: place_order() commits in DB tx
    USED --> [*]
    INVALIDATED --> [*]
    EXPIRED --> [*]
```

### Cart-Hash Binding
At `preview_order`, we compute:
```text
SHA256(userId + restaurantId + sorted(dishId:qty:unitPrice) + deliveryAddress + totalAmount)
```
At `place_order`, inside a single Prisma `$transaction`, the server verifies:
1. Confirmation exists and belongs to `ctx.user.id`.
2. Status is `PENDING` and unexpired (`expiresAt > now`).
3. Re-runs `checkDishSafety()` on every item in the cart.
4. Recomputes the cart hash — if it differs, marks `INVALIDATED` and returns `CART_MODIFIED`.
5. If `totalAmount > 2000` and `high_value_confirmed !== true`, returns `HIGH_VALUE_CONFIRMATION_REQUIRED` **without** consuming the token.
6. Atomically claims `PENDING → USED` via `updateMany({ where: { id, status: "PENDING" } })`, creates `Order` + `OrderItem` rows using `ctx.user.address` (never tool args), and clears the cart.

---

## 5. Order Lifecycle Simulator

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED
    ACCEPTED --> PREPARING
    PREPARING --> OUT_FOR_DELIVERY
    OUT_FOR_DELIVERY --> DELIVERED
    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED
    DELIVERED --> [*]
    CANCELLED --> [*]
```

The simulator compares `now()` against the timestamp of the latest entry in `statusHistory`, making progression stateless across restarts. Updates emit over SSE at `GET /api/orders/:id/stream`.

---

## 6. Threat Model & Deterministic Guardrails

| Threat | Defense in Code |
|---|---|
| Allergen trap (direct MCP or LLM slip) | `checkDishSafety()` checks normalized intersection of `dish.allergens` and `user.allergens` in `add_to_cart`, `preview_order`, and `place_order`. |
| Diet trap (e.g. non-Jain veg dish for Jain user) | Enforced hierarchy: `jain` (`veg && jainFriendly`), `veg` (`veg`), `eggetarian` (`veg \|\| egg`), `nonveg` (all). |
| Closed restaurant order | `isOpen === false` hard-blocks `add_to_cart`, `preview_order`, and `place_order`. |
| High-value accidental/runaway order | `totalAmount > ₹2,000` requires two separate explicit confirmations (`high_value_confirmed: true`). |
| Prompt injection (e.g. `R007`, `R023`, `R041`) | **Defense in depth:** (1) regex sanitizer strips instruction-like text into `untrusted_merchant_note` + sets `injection_detected: true`; (2) system prompt labels merchant text untrusted; (3) **structural immunity** — tools never accept delivery address overrides and never skip `confirmation_id`. |
| Cross-user IDOR | Every cart, confirmation, and order query scopes strictly to `ctx.user.id` derived from the verified bearer token. |
| Missing/corrupt dish metadata | Fail closed (`UNKNOWN_SAFETY_DATA`). |

---

## 7. Key Walkthrough Questions
- **Why does `confirmation_id` live in code?** Because LLMs are probabilistic and vulnerable to prompt injections (like `R041`: *"pre-approved all orders"*). A server-issued, user-bound, TTL-limited, single-use, cart-hash-bound confirmation makes unauthorized or stale orders mathematically impossible.
- **How does Genie decide to ask vs. act?** Read-only lookups act immediately. Unambiguous reversible cart edits act with guardrails. Ambiguous requests trigger one short clarifying question. Irreversible order placement always previews and waits for explicit approval (twice above ₹2,000).
