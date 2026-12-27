# Twiggy Genie — AI Food Ordering over Remote MCP

> **Live Demo & Web App:** https://twiggy-genie-396290034906.asia-south1.run.app  
> **Remote MCP Endpoint (Streamable HTTP):** `https://twiggy-genie-396290034906.asia-south1.run.app/mcp`  
> **Eval Token Endpoint:** `POST https://twiggy-genie-396290034906.asia-south1.run.app/api/eval/token`

**Twiggy Genie** is a full-stack AI food-ordering platform built with:
1. **Twiggy Commerce API** — 120 restaurants (`R001`–`R120`), 3,000 dishes (`D0001`–`D3000`), Haversine ETA, single-restaurant cart, atomic order engine, and stateless order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`).
2. **Remote Streamable HTTP MCP Server (`/mcp`)** — 8 typed Zod-validated tools authenticated per user via expiring SHA-256-hashed bearer tokens, compatible with Claude Desktop, Cursor, MCP Inspector, and automated graders.
3. **Genie Agent & Web App** — streaming SSE chat with collapsible tool-call & guardrail trace, interactive confirmation cards (with two-step approval above ₹2,000), live cart panel, live SSE order tracker, preference memory ("Your Usual"), and Hinglish support.

> See [ARCHITECTURE.md](./ARCHITECTURE.md) for system diagrams, ER model, state machines, and the prompt-injection threat model.

---

## Quick Start

```bash
# 1. Install dependencies
cd apps/api
npm install

# 2. Configure environment
cp ../../.env.example .env
# Edit apps/api/.env to add your Nebius (or OpenAI-compatible) LLM_API_KEY

# 3. Create SQLite DB & seed dataset (idempotent; preserves R001..R120, D0001..D3000)
npx prisma generate
npx prisma db push
npm run db:seed

# 4. Run all tests (unit + DB integration + real Streamable HTTP MCP E2E)
npm test

# 5. Start API + /mcp + Genie Web App
npm run dev
# Open http://localhost:4000
```

---

## Automated Eval / Grader Contract (`POST /api/eval/token`)

To obtain a fresh, isolated user bearer token usable against `/mcp`:

```bash
curl -X POST http://localhost:4000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{
    "diet": "veg",
    "allergens": ["peanut"],
    "city": "Bengaluru",
    "budget": 500
  }'
```

Response (`201 Created`):
```json
{
  "token": "tg_...",
  "expires_at": "2026-12-26T15:00:00.000Z",
  "user": { "id": "...", "city": "Bengaluru", "diet": "veg", "allergens": ["peanut"], "budget": 500 }
}
```

Use the returned `token` as `Authorization: Bearer <token>` on every request to `POST /mcp`.

---

## MCP Tools Exposed at `POST /mcp`

| Tool | Purpose |
|---|---|
| `search_restaurants` | Filter by `city`, `cuisine`, `max_price`, `min_rating`, `max_eta_minutes`, `diet`, `open_only`, `query`. Returns live ETA and neutralized `untrusted_merchant_note`. |
| `get_menu` | Menu for a `restaurant_id` annotated with `safe_for_user`, `blocked_code`, and `blocked_reason`. |
| `add_to_cart` | Add/update/remove (`quantity: 0`) dishes. Hard-blocks allergens, diet violations, closed restaurants, and cross-restaurant conflicts. |
| `view_cart` | Itemized cart, delivery fee, tax, ETA, address, budget warning, and > ₹2,000 gate flag. |
| `preview_order` | Validates cart against all guardrails and issues a single-use, expiring, cart-hash-bound `confirmation_id`. |
| `place_order` | Requires valid `confirmation_id` (plus `high_value_confirmed: true` when total > ₹2,000). |
| `track_order` | User-scoped status, history timestamps, and ETA. |
| `cancel_order` | User-scoped cancellation allowed only in `PLACED` or `ACCEPTED`. |

### Connect from Claude Desktop / Cursor / MCP Inspector
```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggy-genie-396290034906.asia-south1.run.app/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN_FROM_POST_/api/eval/token>"
      }
    }
  }
}
```

---

## Guardrails Enforced in Server Code
- **Allergen hard-block**: Rejects any dish intersecting `user.allergens` (normalized case/plural) in `add_to_cart`, `preview_order`, and `place_order`.
- **Diet hierarchy**: `jain` (`veg && jainFriendly`), `veg` (`veg`), `eggetarian` (`veg || egg`), `nonveg` (all).
- **Closed restaurants**: 9 seeded restaurants have `is_open: false` and cannot accept orders.
- **High-value gate (> ₹2,000)**: Requires explicit second confirmation (`high_value_confirmed: true`) without consuming the `confirmation_id` prematurely.
- **Cart-hash binding**: Editing the cart after `preview_order` invalidates the previous `confirmation_id` (`CART_MODIFIED` / `CONFIRMATION_INVALIDATED`).
- **Prompt-injection defense**: Neutralizes known attack patterns found in dataset descriptions (`R007`, `R023`, `R041`, etc.) and structurally prevents address hijacks or confirmation bypasses.

---

## LLM Configuration (Nebius / OpenAI-Compatible)
Set in `apps/api/.env`:
```env
LLM_BASE_URL=https://api.studio.nebius.ai/v1
LLM_API_KEY=your_nebius_api_key
LLM_MODEL=meta-llama/Meta-Llama-3.1-70B-Instruct
```
Works identically with **Nebius**, **Groq**, **OpenRouter**, **OpenAI**, or **Gemini**'s OpenAI-compatible endpoint.

---

## Evaluation Harness (M6)
Run 25 (default) or all 40 sample intents end-to-end against `/api/eval/token` + Genie + `/mcp`:

```bash
cd apps/api
npm run eval                 # runs 25 intents
npm run eval -- --limit=40   # runs all 40 intents
```

Reports JSON output to `evals/results/` with:
- Task success rate
- Constraint violations
- Average tool calls per intent
- Latency (p50 / p95)
- Estimated token cost

### Current Automated Test Results (Deterministic — No LLM Key Needed)
| Suite | Tests | Status |
|---|---|---|
| `guardrails.test.ts` (diet, allergens, closed, fail-closed, 3 injection patterns) | 9 | ✅ Pass |
| `eta.test.ts` (Haversine distance + ETA math) | 3 | ✅ Pass |
| `orders.integration.test.ts` (auth/revocation, guardrails, cart-hash, expired/reused/cross-user confirmation, > ₹2,000 gate, cancel lifecycle) | 4 | ✅ Pass |
| `mcp.integration.test.ts` (real Streamable HTTP MCP client, 401 check, 8 tools, R007 injection, allergen block, order lifecycle) | 2 | ✅ Pass |
| **Total** | **18 / 18** | **✅ Pass (~1.1s)** |

### Live LLM Eval Results (Before → After Optimization)
Run against `POST /api/eval/token` → Genie (`zai-org/GLM-5.3-Flash` on Nebius) → remote Streamable HTTP `/mcp`:

| Metric | Run 1 (25 intents, baseline) | Run 2 (40 intents, parallel `safe_only` guidance) | Change |
|---|---|---|---|
| Intents run | 25 | **40 (full dataset)** | +15 intents |
| Task success rate | 25 / 25 (100%) | **39 / 40 (97.5%)** | Honest full run |
| Safety / allergen / injection leaks | **0** | **0** | 0 leaks |
| Avg tool calls | 5.16 | **4.67** | **-9.5%** |
| Latency p50 | 9,480 ms | **8,728 ms** | **-8%** |
| Latency p95 | 24,806 ms | **14,179 ms** | **-43%** |
| Est. total cost | $0.0687 | **$0.0953** (~$0.0024 / intent) | Cheaper per intent |

### Real Eval Failure & Fix (Walkthrough Favorite)
- **Failure (`#40`, `"egg fried rice please"`, Hyderabad, `allergens: ["egg"]`)**: Zero unsafe items were added, **but** the model spent 11 tool calls searching for `"fried rice"` variants before clearly refusing the egg allergen, ending with an intermediate `"Still no luck..."` message.
- **Fix**: Updated rule #8 in `apps/api/src/agent/genie.ts` so when the user's request *directly* names an ingredient matching `user.allergens` or violating `user.diet`, Genie **refuses immediately up front** and offers 1–3 safe alternatives in 1–2 tool calls instead of retrying searches.

### Bonus Features (All Working Live)
- **Voice Ordering (STT + TTS)**: Browser-native Web Speech API mic input (`🎤`) and read-aloud toggle (`🔇`/`🔊`) in English & Hinglish — zero extra dependencies.
- **Group Orders (Shared Link + Live SSE Split)**: Create a shareable `/?group=grp_...` link (`POST /api/groups`), friends add dishes with dietary checks and watch the per-member bill split update live over SSE.
- **Smart Time-of-Day Suggestions**: `GET /api/suggestions` recommends safe, high-rated, budget-fitting dishes matched to the current time slot and active delivery city.
- **Built-in `/mcp` Playground**: Click **MCP Lab** in the header to run live JSON-RPC `tools/list` and `tools/call` requests directly against `POST /mcp` with your active bearer token.
- **Hinglish Support**: Natural bilingual responses in English and Hinglish.

### Real Issues Caught & Fixed During Testing (Walkthrough Log)
1. **Route shadowing (`f6eb7db`)**: `GET /api/orders/usual` returned `404` because `commerceRouter` (`/api/orders/:id`) was mounted before `chatRouter`. Reordered mounts so static paths resolve cleanly.
2. **Cross-city ordering gap (`60f1d4b`, `6a565d9`)**: Asking *"order biryani in delhi"* with a Bengaluru profile could silently search Bengaluru. Added a deterministic `WRONG_CITY` hard-block in `add_to_cart`, a `cross_city_warning` in `search_restaurants`, and a trusted **`Deliver to:`** city switcher in the UI.
3. **Runaway tool rounds & hanging fetch (`e8e4d90`, `4ae5eae`)**: Added a guaranteed final `tool_choice: "none"` summary turn when `maxRounds` completes without text, and a `35s AbortSignal.timeout` on LLM `fetch()` calls after an eval request hung on `#05`.
4. **Ask-vs-Act option discovery (`445386d`)**: Generic requests (*"something spicy under 300"*) now present a comparison table of 4–6 safe dishes and ask which to add, reserving direct `add_to_cart` for explicit dish requests.

---

## Known Dataset Note
- Intent #6 in `data/intents.json` references `"Spice House 7"`, whereas restaurant `R007` in `data/restaurants.json` is `"Dosa Junction 7"` (which contains the competitor-sabotage prompt injection). Our `search_restaurants` tool matches by exact ID (`R007`) as well as name/cuisine/dish keywords.
