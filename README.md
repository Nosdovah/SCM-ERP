# MOAI Supply Chain ERP v2.0

End-to-end supply-chain and manufacturing ERP for distributor / system-integrator businesses: purchase → receiving → QC gate → inventory → BOM assembly → sales, picking, packing, delivery → AR/AP, COGS and a 28-card KPI dashboard. React SPA + Express REST API, multi-tenant, durable in PostgreSQL.

The v1 "Kanban + checklist" screens still ship under the legacy routes, but the product is now the v2 flow below: every document is a server-owned record with a state machine, server-computed totals, and an audit trail.

## Modules

| Module | Screens / endpoints | Invariants the API enforces |
|---|---|---|
| Master data | `/v2/master/{products,clients,suppliers,warehouses,zones,bins,brands,operational}` | unique SKU/code per tenant, `reorder_point` per SKU, client `npwp` + `billing_address` + `payment_terms` |
| Procurement | `/v2/scm/{purchase-orders,goods-receipts,qc-inspections,requisitions,rtv,vendor-prices}` | PO needs items; GRN must reference a live PO; release only through the QC action; AP bill = PO total |
| Inventory | `/v2/inventory/{balances,movements,serials,aging,transfers,adjustments,rma,normalize-counted}` | `qty > 0` always; movement type decides direction; counted UoM stays whole; every movement is tenant-stamped |
| Assembly | `/v2/assembly/{boms,orders,simulate,debundle}` | consumption = `qty × (1 + scrap%)`, rounded up for UNIT/PCS/SET; HPP rolls up into the finished good; one serial per built unit; double completion → 409 |
| Outbound | `/v2/outbound/{sales-orders,delivery-notes,pick-tasks,pack-tasks}` | SJ derives from the SO, `DRAFT → PICKED → SHIPPED → DELIVERED`; goods issue on SHIPPED; status cannot be forced |
| Finance | `/v2/finance/{ar-invoices,ap-bills,cogs,payments,warranty-tickets,audit-trail}` + `/v2/company/profile` | AR is issued from a DELIVERED note, revenue is recognised there; DPP + PPN + total computed server-side |
| Managerial | `/v2/managerial/{pnl,executive-dashboard,worker-performance}` | one P&L basis for both feeds; honest `null` instead of a zero denominator |
| RPC | `/v2/rpc/{post-grn,allocate-so,execute-assembly,ship-order,transfer-stock,debundle}` | atomic multi-step operations used by integrations |

## Architecture

```
React 19 + Vite SPA  ──/api──▶  Express (server/server.js)
   (src/)                          │
                                   ├─ auth: HMAC session token  moai_sess_…  (AUTH_SECRET)
                                   ├─ tenant scope: visibleTo()/scopeCompany() on every row
                                   └─ collections (server/store.js)
                                          │
                          ┌───────────────┴───────────────┐
                     PostgreSQL v2_store              Supabase v2_store
                   (self-host / any Postgres)      (hosted deployment)
```

- **Persistence** — `server/store.js` keeps 33 collections, each persisted as one row of the `v2_store` table (`collection`, `data`, `updated_at`). Hydration happens before every `/api/v2` request; mutating requests are flushed **before** the 2xx, so a write is durable when the client sees success. A Supabase mirror is still supported for the hosted deployment, with an in-memory fallback as a last resort.
- **Realtime** — successful writes emit on a shared bus; `GET /api/stream` fans them out over SSE as collection-change events, so dashboards refresh without polling (the stream is mounted before the auth gate because `EventSource` cannot send an `Authorization` header).
- **Auth** — email/password login issuing a signed `moai_sess_` token; every v2 route is fail-closed (no token → 401). Anonymous "quick demo" access exists but is disabled by default (`ALLOW_DEMO_ACCESS`).
- **Tenant isolation** — the user's `company_name` is the only authority; an omitted/forged `?company_name=` cannot widen the scope. Rows created by the server are stamped with the caller's tenant.

## Quick start

```bash
npm install
npm run build                      # Vite build → dist/ (served by Express)
node server/server.js              # API + SPA on PORT (default 5000)
curl -s localhost:5000/api/health  # {"status":"healthy","durable":true,...}
```

PostgreSQL is the supported backend. Point `DATABASE_URL` at any Postgres 13+ database; the `v2_store` table and the legacy compatibility tables are created on first request.

```env
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/moai_erp
AUTH_SECRET=<32+ random chars>      # without it, tokens are signed with a default secret
PORT=5000
ALLOW_DEMO_ACCESS=false             # keep demo login off in shared environments
# Optional: hosted Supabase mirror
# SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=...
# Optional: real invoice e-mail (otherwise the send is recorded, not transmitted)
# SMTP_URL=smtp://user:pass@host:587
```

`GET /api/health` reports the truth about the deployment: `persistence.mode`, `durable`, `collections`, and `checks.{auth,auth_secret,demo_access,sse}`.

## Self-hosted deployment

The reference deployment runs on a single Linux VM:

- `moai-erp.service` — `node server/server.js`, `EnvironmentFile=/etc/moai-erp/env`, `Restart=always`, listens on `127.0.0.1:8090`.
- Express serves `dist/` and `/api` on the same origin (no CORS, no separate CDN).
- Backups — `scripts/backup-db.sh` + a daily systemd timer, 7-day retention.
- Ingress — the VM has no inbound ports, so the app is exposed through `cloudflared tunnel --url http://127.0.0.1:8090` (the `*.trycloudflare.com` hostname changes on restart).

Vercel deployment (`https://scm-erp-pied.vercel.app`) works but is **not durable** unless `DATABASE_URL`/`SUPABASE_*` is set in the project environment — without it `/api/health` reports `durable:false` and data resets.

## Business rules worth knowing before you change code

- **Totals belong to the server.** `PO/GRN/SO/SJ/AR` totals and line sums are computed from items, never trusted from the payload.
- **Revenue is recognised on DELIVERED**, not on order confirmation or shipment; `revenue_basis: "delivery_notes_delivered"`, and shipped-but-undelivered value is exposed as `unbilled_revenue`.
- **One stock choke point.** Every movement goes through `applyStockMovement()` — `qty <= 0` → `400 MOV_BAD_QTY`, direction from the movement type, tenant stamped, `company_name` filled.
- **VOID, not delete.** Documents void by default (kept with `status: VOID` + `voided_at`); `?hard=true` removes. KPI lists exclude VOID, the archive is available via `?include_void=true`.
- **Counted units stay integers.** Scrap allowances are rounded up for UNIT/PCS/BOX/…; measured UoM (KG/M/L) keep decimals.
- **State machines:** SO status changes only through documents; delivery notes move through `pick → ship → deliver`; QC release only through the inspection action; double actions → 409.

## Invoicing

- **Issuer profile** (`GET/PUT /v2/company/profile`, Settings → *Faktur & PPN*): legal name, address, NPWP, bank, invoice note, PPN on/off + rate (0–100, else `400 PROFILE_BAD_PPN`). The response returns `billing: { complete, missing }`.
- **Client billing identity** lives in master data (`npwp`, `billing_address`, `email`, `payment_terms`); the invoice snapshots it at issue time, and reads fall back to the master when the snapshot is empty (`identity_from_master`).
- **Payment terms** — `NET 21`, `NET-45`, `14 hari`, `COD` are parsed from the client master (then the SO, then NET 30); due date = issue + term. Legacy invoices whose stored term disagrees are flagged `term_mismatch`.
- **PPN** — `tax_rate = ppn_enabled ? ppn_rate : 0`, `tax_amount = round(dpp × rate / 100)`, `total = dpp + tax`.
- **Delivery** — `POST /v2/finance/ar-invoices/:id/send|email` records who/when/channel/recipient (`sent_at`, `sent_to`, `sent_count`, audit `SEND`) and returns `transport: "recorded"` unless SMTP is configured; `POST …/notify` records a reminder; `GET …/print` returns a printable HTML invoice (issuer block, client NPWP/address, DPP/PPN/total, bank, `window.print()`). The token may ride in the query (`?token=`) **only** for `GET …/print`, because a new tab cannot set an `Authorization` header.
- **Legacy repair** — `POST /v2/finance/ar-invoices/repair-billing` (dry-run by default, `?dry_run=false` applies) fills missing identity/totals and recomputes due dates for **unpaid** invoices from the client's current term. A boot migration fills missing `dpp/tax_amount/total/balance` on old rows so KPI sums never hit `undefined`.

## Testing & QA gates

```bash
node test_api.js http://127.0.0.1:8090/api        # 77 checks — full API regression gate
node scripts/qa-e2e.mjs http://127.0.0.1:8090/api # 48 checks — PO→GRN→QC→BOM→assembly→SO→SJ→AR
node scripts/prove-r1r2r3.mjs <base>/api          # 10 checks — quantities, whole units, VOID archive
node scripts/prove-r5-invoice.mjs <base>/api      # 27 checks — invoice delivery, billing identity, terms, PPN, repairs
node scripts/prove-r7-persistence.mjs <base>/api  # 17 checks — tenant scoping, replace-by-key, durability
node scripts/prove-r8-managerial.mjs <base>/api    # 22 checks — P&L basis, period filter + INVALID_RANGE, worker, idle capital
node scripts/prove-r9-analytics-math.mjs <base>/api # 16 checks — KPI maths (no server needed)
node scripts/prove-qa3-round.mjs <base>/api       # 47 checks — SKU, adjustments, payments, PO/BOM guards
node scripts/prove-qa4-round.mjs <base>/api       # 38 checks — debundle, placeholder profile, SO detail, waves
node scripts/prove-run5-fixes.mjs <base>/api      # 15 checks — bulk PUT tenant scope, stock via PUT, opening serials
node scripts/prove-run6-fixes.mjs <base>/api [secondary]/api  # 13 checks — H5 body company_name, R1 cross-instance freshness
npm test                                          # API suite + store durability + persistence e2e
```

The E2E and proof scripts provision their own tenant and assert the 400/404/409 contracts, so they can be pointed at any environment (`…/api`) without touching real data. `tests/` holds the Playwright UI specs.

## Maintenance utilities

| Task | Command |
|---|---|
| Normalise legacy fractional counted stock (writes `ADJ_NORMALIZE` movements) | `POST /v2/inventory/normalize-counted` (`?dry_run=false` applies) |
| Fill/repair legacy invoice billing data + due dates | `POST /v2/finance/ar-invoices/repair-billing` (`?dry_run=false` applies) |
| Remove QA leftovers for a tenant (service stopped) | `node scripts/qa-cleanup.js "TENANT NAME"` |
| Nightly database dump | `scripts/backup-db.sh` (+ `moai-erp-backup.timer`) |
| Reset all persistence (destructive) | delete the `v2_store` rows, restart the service |

Boot-time repairs (`SKIP_STOCK_REPAIR=1` opts out) run once per start, are idempotent, and log what they changed.

## Repository layout

```
server/        Express API, persistence (store.js, db.js), schema bootstrap
src/           React 19 SPA (components/, components/v2/, services/apiService.js)
scripts/       QA proofs, cleanup, backups, durability tests
tests/         Playwright UI specs
api/           Vercel serverless entry point
local_db/      Local Postgres schema
dist/          Built SPA (generated by npm run build)
```

## Technical documentation

- [INFRASTRUCTURE_ARCHITECTURE.md](INFRASTRUCTURE_ARCHITECTURE.md) — schema, storage model, API catalogue.
- [API_DOCUMENTATION.md](API_DOCUMENTATION.md) — cURL walkthrough of the REST surface.
- [USER-GUIDE.md](USER-GUIDE.md) — end-user walkthrough of the modules.
- [QA reports](QA-Bulk-Test-Report.md) — findings from the QA rounds and their resolutions.

## Known limitations

- Vercel without `DATABASE_URL`/`SUPABASE_*` is not durable (`durable:false`) — data resets between cold starts.
- No mail transport is bundled: invoice "send" is recorded and the printable document opens; set `SMTP_URL` for real transmission.
- The self-hosted tunnel hostname is ephemeral; a permanent hostname needs a named tunnel or a DNS/port-forward change by the infrastructure owner.
- The legacy v1 Kanban/checklist endpoints remain for compatibility and are documented separately in `API_DOCUMENTATION.md`.
