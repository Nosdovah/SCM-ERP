// Automated REST API Test Suite for MOAI Supply Chain ERP
// Usage: node test_api.js [BASE_URL]
// Example: node test_api.js http://localhost:5000/api
//          node test_api.js https://scm-erp-pied.vercel.app/api
//
// Round 4 gate additions:
//   * auth is fail-closed — protected routes must answer 401 without a token
//   * demo/login must return a server-signed `moai_sess_` token
//   * Inbound Return validates SKU/qty/value and posts a valued RTV_OUT
//   * credit note must reduce the linked AP bill
//   * KPI feeds used by /analytics must answer with readable shapes
//   * /health must expose persistence durability (release gate: durable:false = not shippable)

import { spawn } from 'node:child_process';

const BASE_URL = process.argv[2] || process.env.API_URL || 'http://localhost:5000/api';

console.log(`====================================================`);
console.log(`🧪 Starting MOAI SCM-ERP API Test Suite`);
console.log(`   Target: ${BASE_URL}`);
console.log(`====================================================\n`);

let passedTests = 0;
let failedTests = 0;
let spawnedServer = null;
let token = null;

async function checkOrStartServer() {
  try {
    const res = await fetch(`${BASE_URL}/health`);
    if (res.ok) {
      console.log(`⚡ Connected to active server at ${BASE_URL}\n`);
      return;
    }
  } catch {
    // Server is not currently reachable
  }

  if (BASE_URL.includes('localhost:5000')) {
    console.log(`⚡ Server not detected on localhost:5000. Auto-starting server/server.js in background...`);
    spawnedServer = spawn('node', ['server/server.js'], {
      stdio: 'pipe'
    });

    const start = Date.now();
    while (Date.now() - start < 10000) {
      try {
        const res = await fetch(`${BASE_URL}/health`);
        if (res.ok) {
          console.log(`✅ Server started successfully! Beginning test suite...\n`);
          return;
        }
      } catch {
        await new Promise(r => setTimeout(r, 400));
      }
    }
    throw new Error('Could not connect to server after 10s of launch.');
  }
}

let sessionCompany = null;

async function test(name, fn) {
  try {
    process.stdout.write(`⏳ Testing: ${name}... `);
    await fn();
    console.log(`✅ PASS`);
    passedTests++;
  } catch (err) {
    console.log(`❌ FAIL`);
    console.error(`   Error: ${err.message}`);
    failedTests++;
  }
}

function authHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra
  };
}

async function request(endpoint, options = {}) {
  const url = `${BASE_URL}${endpoint}`;
  const res = await fetch(url, {
    ...options,
    headers: authHeaders(options.headers)
  });
  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`HTTP ${res.status}: ${errorBody}`);
  }
  return res.json();
}

async function rawCall(path, opts = {}) {
  return fetch(`${BASE_URL}${path}`, {
    ...opts,
    headers: authHeaders(opts.headers)
  });
}

async function expectStatus(path, expected, opts = {}) {
  const res = await fetch(`${BASE_URL}${path}`, { ...opts, headers: authHeaders(opts.headers) });
  const raw = await res.text();
  if (res.status !== expected) {
    throw new Error(`expected HTTP ${expected}, got ${res.status}: ${raw.slice(0, 160)}`);
  }
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

const num0 = (v) => Number(v) || 0;

const listOf = (payload) => {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['items', 'data', 'rows', 'quotes', 'results', 'records', 'list', 'products']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
};

async function runSuite() {
  let createdOrderId = null;
  let createdUserId = null;
  let createdRtvId = null;

  try {
    await checkOrStartServer();

    // 0. Authentication gate (QA Round 4 CRITICAL-1)
    await test('GET /v2/master/products without token → 401 (fail-closed)', async () => {
      await expectStatus('/v2/master/products', 401);
    });

    await test('GET /v2/finance/ap-bills without token → 401', async () => {
      await expectStatus('/v2/finance/ap-bills', 401);
    });

    await test('POST /v2/master/products without token → 401 (anonymous write refused)', async () => {
      await expectStatus('/v2/master/products', 401, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: 'QA-NOAUTH-TEST', name: 'should not exist' })
      });
    });

    await test('GET /items without token → 401 (legacy routes gated)', async () => {
      await expectStatus('/items', 401);
    });

    await test('GET /company-users without token → 401', async () => {
      await expectStatus('/company-users', 401);
    });

    await test('Garbage token is rejected → 401', async () => {
      await expectStatus('/v2/inventory/balances', 401, { headers: { Authorization: 'Bearer garbage_token_xyz' } });
    });

    await test('Session bootstrap: demo when enabled, real login when disabled', async () => {
      let data = null;
      const demo = await fetch(`${BASE_URL}/auth/demo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      if (demo.ok) {
        data = await demo.json();
        console.log('\n   (demo access enabled)');
      } else if (demo.status === 403 || demo.status === 404) {
        // Quick Demo is disabled in environments holding real data, so the
        // suite signs in to its own stable tenant (registered on first run).
        // A fixed account matters: a fresh tenant per run means no fixtures,
        // no archived rows and no accumulated state to assert against.
        const email = 'qa.suite@moai.test';
        const password = 'QaSuite#2026';
        const company = 'QA SUITE';
        await fetch(`${BASE_URL}/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password, company_name: company, role: 'Admin' })
        });
        const login = await fetch(`${BASE_URL}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password })
        });
        if (!login.ok) throw new Error(`login for the QA tenant failed: HTTP ${login.status}`);
        data = await login.json();
        console.log(`\n   (demo disabled — signed in as ${email})`);
      } else {
        throw new Error(`unexpected /auth/demo status: HTTP ${demo.status}`);
      }
      token = data?.session?.token || data?.token;
      if (!token || !token.startsWith('moai_sess_')) throw new Error('token is not signed by the server');
      sessionCompany = data?.session?.user?.user_metadata?.company_name || data?.user?.user_metadata?.company_name || null;
      if (!sessionCompany) throw new Error('session has no company_name');
    });

    // Fixtures: a brand-new tenant starts empty, so the suite provisions the
    // minimum dataset instead of depending on demo seed rows.
    await test('Fixture bootstrap: products + supplier + BOM for the QA tenant', async () => {
      const existing = listOf(await request('/v2/master/products'));
      const have = new Set(existing.map((p) => p.sku));
      // Rows created before the fixture carried thresholds are re-created, so
      // the reorder KPI assertion has a real per-SKU value to read.
      for (const row of existing.filter((p) => /^QA-(CPU|RAM|CASE)-01$/.test(p.sku || ''))) {
        await request(`/v2/master/products/${row.id}?hard=true`, { method: 'DELETE' });
        have.delete(row.sku);
      }
      const mk = (sku, name, cost, price, stock, serial, reorderPoint) => {
        if (have.has(sku)) return Promise.resolve();
        return request('/v2/master/products', {
          method: 'POST',
          body: JSON.stringify({ sku, name, uom: 'UNIT', category: 'COMPONENT', cost_price: cost, unit_price: price, stock, is_serial: serial, item_type: 'COMPONENT', reorder_point: reorderPoint, reorder_qty: reorderPoint * 2 })
        });
      };
      await mk('QA-CPU-01', 'QA CPU', 2500000, 3000000, 20, false, 5);
      await mk('QA-RAM-01', 'QA RAM', 750000, 900000, 60, false, 25);
      await mk('QA-CASE-01', 'QA Case', 500000, 650000, 10, false, 8);
      // Idempotent: the tenant is reused between runs, so 409 here is expected.
      await rawCall('/v2/master/suppliers', {
        method: 'POST',
        body: JSON.stringify({ name: 'QA SUPPLIER NUSANTARA', lead_time_days: 7, on_time_rate: '92%' })
      });
      const bomBody = {
        target_sku: 'QA-PC-01',
        name: 'QA PC Build',
        labor_cost: 150000,
        overhead_cost: 100000,
        components: [
          { component_sku: 'QA-CPU-01', qty: 1, scrap_pct: 1 },
          { component_sku: 'QA-RAM-01', qty: 2, scrap_pct: 0.5 }
        ]
      };
      const existingBom = listOf(await request('/v2/assembly/boms')).find((b) => b.target_sku === 'QA-PC-01');
      if (existingBom) {
        await request(`/v2/assembly/boms/${existingBom.id}`, { method: 'PUT', body: JSON.stringify(bomBody) });
      } else {
        await request('/v2/assembly/boms', { method: 'POST', body: JSON.stringify(bomBody) });
      }
      const after = listOf(await request('/v2/master/products'));
      if (after.length < 3) throw new Error('fixtures were not persisted');
      if (!listOf(await request('/v2/assembly/boms')).length) throw new Error('BOM fixture missing');
    });

    await test('GET /auth/me with token → authenticated user', async () => {
      const data = await request('/auth/me');
      if (!data?.authenticated) throw new Error('authenticated flag missing');
    });

    await test('POST /auth/login with wrong password → 401', async () => {
      await expectStatus('/auth/login', 401, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: `nobody-${Date.now()}@qa.local`, password: 'wrong-password' })
      });
    });

    // 1. Healthcheck
    await test('GET /health (status, persistence mode & durability flag)', async () => {
      const data = await request('/health');
      if (data.status !== 'healthy') throw new Error(`Status not healthy: ${data.status}`);
      if (typeof data.durable !== 'boolean') throw new Error('health.durable missing — release gate cannot detect a memory store');
      if (!data.persistence || typeof data.persistence.mode !== 'string') throw new Error('health.persistence.mode missing');
      if (!data.checks || data.checks.auth !== 'fail-closed') throw new Error('health.checks.auth must report fail-closed');
    });

    await test('Every response advertises X-Store-Durable', async () => {
      const res = await fetch(`${BASE_URL}/health`);
      const flag = res.headers.get('x-store-durable');
      if (flag !== 'true' && flag !== 'false') throw new Error(`X-Store-Durable missing (got ${flag})`);
    });

    // 2. Companies
    await test('GET /companies (List Companies)', async () => {
      const data = await request('/companies');
      if (!Array.isArray(data)) throw new Error('Response is not an array');
      if (!data.length) throw new Error('Company list is empty');
    });

    // 3. Suppliers & Items (legacy compat, now authenticated)
    await test('GET /suppliers (List Suppliers)', async () => {
      const data = await request('/suppliers');
      if (!Array.isArray(data)) throw new Error('Response is not an array');
    });

    await test('GET /items (List SKUs & Check Stock)', async () => {
      const data = await request('/items');
      if (!Array.isArray(data)) throw new Error('Response is not an array');
    });

    // 4. Orders CRUD & State Transition
    await test('POST /orders (Create Kanban Order)', async () => {
      createdOrderId = `TEST-${Date.now()}`;
      const newOrder = {
        id: createdOrderId,
        title: 'MSI Modern Series (Low): Full Polycarbonate, Slim Bezel',
        stage: 'cpo_esta',
        priority: 'High',
        assignee: 'CI Bot Tester',
        quantity: 10,
        user_email: 'tester@moai.erp'
      };
      const data = await request('/orders', {
        method: 'POST',
        body: JSON.stringify(newOrder)
      });
      if (!data.id) throw new Error('Order creation did not return id');
    });

    await test('GET /orders (Fetch Orders and Verify Created Order)', async () => {
      const data = await request('/orders');
      const found = data.find(o => o.id === createdOrderId);
      if (!found) throw new Error(`Created order ${createdOrderId} not found in listing`);
    });

    await test('PATCH /orders/:id/stage (Advance Order Stage to vc_wbs)', async () => {
      const data = await request(`/orders/${createdOrderId}/stage`, {
        method: 'PATCH',
        body: JSON.stringify({ stage: 'vc_wbs', user_email: 'tester@moai.erp' })
      });
      if (!data.success) throw new Error('Failed to update stage');
    });

    await test('GET /orders/:id/history (Verify Audit Trail)', async () => {
      const data = await request(`/orders/${createdOrderId}/history`);
      if (!Array.isArray(data) || data.length === 0) throw new Error('Audit logs empty for order');
    });

    await test('GET /notifications (Fetch Recent Company Activity)', async () => {
      const data = await request('/notifications?limit=5');
      if (!Array.isArray(data)) throw new Error('Notifications response is not an array');
    });

    // 5. Modul v2.0 REST API Endpoints
    await test('GET /v2/master/products (Master Data v2.0)', async () => {
      const data = await request('/v2/master/products');
      if (!Array.isArray(data) || data.length === 0) throw new Error('v2 products list is empty');
    });

    await test('GET /v2/inventory/balances (Stock Balances & Valuation)', async () => {
      const data = await request('/v2/inventory/balances');
      const total = typeof data.total_valuation === 'number' ? data.total_valuation : null;
      if (total === null) throw new Error('inventory valuation missing');
      if (total <= 0) throw new Error('Inventory valuation non-positive');
    });

    await test('GET /v2/inventory/movements (Stock Ledger)', async () => {
      const data = await request('/v2/inventory/movements');
      if (!Array.isArray(data)) throw new Error('Stock movements is not an array');
    });

    await test('GET /v2/scm/purchase-orders (SCM Purchase Orders)', async () => {
      const data = await request('/v2/scm/purchase-orders');
      if (!Array.isArray(data)) throw new Error('Purchase orders is not an array');
    });

    await test('GET /v2/assembly/boms (BOM Assembly Recipes)', async () => {
      const data = await request('/v2/assembly/boms');
      if (!Array.isArray(data) || data.length === 0) throw new Error('BOM recipes is empty');
    });

    await test('GET /v2/outbound/sales-orders (Outbound Sales Orders)', async () => {
      const data = await request('/v2/outbound/sales-orders');
      if (!Array.isArray(data)) throw new Error('Sales orders is not an array');
    });

    await test('GET /v2/finance/ap-bills (Finance AP Bills)', async () => {
      const data = await request('/v2/finance/ap-bills');
      if (!Array.isArray(data)) throw new Error('AP bills is not an array');
    });

    // 5b. KPI feeds consumed by /analytics (PR #28)
    await test('GET /v2/managerial/executive-dashboard (KPI header)', async () => {
      const data = await request('/v2/managerial/executive-dashboard');
      if (typeof data.total_warehouse_valuation !== 'number') throw new Error('total_warehouse_valuation missing');
      if (!('gross_margin_pct' in data)) throw new Error('gross_margin_pct missing');
    });

    await test('GET /v2/managerial/pnl (P&L feed)', async () => {
      const data = await request('/v2/managerial/pnl');
      if (!data || typeof data !== 'object') throw new Error('P&L payload missing');
    });

    await test('GET /v2/finance/cogs (margin source)', async () => {
      const data = await request('/v2/finance/cogs');
      if (!Array.isArray(listOf(data))) throw new Error('COGS payload unreadable');
    });

    await test('GET /v2/inventory/aging (buckets + idle capital)', async () => {
      const data = await request('/v2/inventory/aging');
      if (!data || typeof data !== 'object') throw new Error('aging payload missing');
      if (!data.buckets && !Array.isArray(listOf(data)) && typeof data.idle_capital !== 'number') {
        throw new Error('aging payload has no buckets / idle_capital');
      }
    });

    await test('GET /v2/managerial/worker-performance (productivity feed)', async () => {
      await request('/v2/managerial/worker-performance');
    });

    // KPI contract (QA KPI report): the dashboard must be able to compute a real
    // BOM roll-up and real reorder thresholds, and the valuation endpoints must
    // agree inside one request batch.
    await test('Master products expose reorder_point (no hardcoded threshold)', async () => {
      const rows = (await request('/v2/master/products')).filter((p) => Number(p.reorder_point) > 0);
      if (!rows.length) throw new Error('no product carries reorder_point — KPI falls back to a constant');
      const distinct = new Set(rows.map((p) => Number(p.reorder_point)));
      if (distinct.size < 2) throw new Error('every SKU reports the same reorder_point — profile not per SKU');
    });

    await test('BOM payload supports a real roll-up (components + labor + overhead)', async () => {
      const boms = await request('/v2/assembly/boms');
      if (!Array.isArray(boms) || !boms.length) throw new Error('no BOM returned');
      const b = boms.find((x) => Array.isArray(x.components) && x.components.length);
      if (!b) throw new Error('BOM has no components array');
      const c = b.components[0];
      if (!c.component_sku && !c.sku) throw new Error('component rows missing sku');
      if (!('qty' in c) || !('scrap_pct' in c)) throw new Error('component rows missing qty/scrap_pct');
      if (!('labor_cost' in b) || !('overhead_cost' in b)) throw new Error('BOM missing labor_cost/overhead_cost');
    });

    // --- QA simulasi Run 2 (F1..F8) ------------------------------------------
    await test('Revenue is recognised when the delivery note is DELIVERED (F1)', async () => {
      const pnlBefore = await request('/v2/managerial/pnl');
      const before = num0(pnlBefore.gross_revenue);
      // Legacy instances may still be on the AR-invoice fallback basis (no DELIVERED
      // note yet). The first delivered note switches the basis to delivery notes, so
      // pre-existing legacy invoice revenue is intentionally no longer counted.
      const legacyFallback = pnlBefore.revenue_basis === 'ar_invoices';
      const prod = listOf(await request('/v2/master/products')).find((p) => Number(p.unit_price) > 0);
      const so = await request('/v2/outbound/sales-orders', {
        method: 'POST',
        body: JSON.stringify({ client_name: 'QA REVENUE CLIENT', items: [{ sku: prod.sku, qty: 1, unit_price: Number(prod.unit_price) }] })
      });
      const afterSo = await request('/v2/managerial/pnl');
      if (num0(afterSo.gross_revenue) !== before) throw new Error('a confirmed SO was booked as revenue before shipping');

      const created = await request('/v2/outbound/delivery-notes', { method: 'POST', body: JSON.stringify({ so_number: so.so_number }) });
      const sj = created.delivery_note;
      if (String(sj.status).toUpperCase() !== 'DRAFT') throw new Error(`SJ created as ${sj.status}, expected DRAFT`);
      if (created.invoice) throw new Error('AR invoice issued before the note was delivered');
      const afterDraft = await request('/v2/managerial/pnl');
      if (num0(afterDraft.gross_revenue) !== before) throw new Error('a DRAFT delivery note was booked as revenue');

      await request(`/v2/outbound/delivery-notes/${sj.id}/ship`, { method: 'POST' });
      const afterShip = await request('/v2/managerial/pnl');
      if (num0(afterShip.gross_revenue) !== before) throw new Error('revenue was recognised at SHIPPED instead of DELIVERED');
      if (num0(afterShip.unbilled_revenue) <= 0) throw new Error('shipped-but-not-delivered value is not reported as unbilled');

      await request(`/v2/outbound/delivery-notes/${sj.id}/deliver`, { method: 'POST' });
      const afterDeliver = await request('/v2/managerial/pnl');
      const expectedRevenue = legacyFallback ? Number(so.total) : before + Number(so.total);
      if (num0(afterDeliver.gross_revenue) !== expectedRevenue) {
        throw new Error(`revenue after delivery ${afterDeliver.gross_revenue}, expected ${expectedRevenue}`);
      }
      if (afterDeliver.revenue_basis !== 'delivery_notes_delivered') throw new Error(`revenue_basis=${afterDeliver.revenue_basis}`);
      if (num0(afterDeliver.unbilled_revenue) !== Math.max(0, num0(afterShip.unbilled_revenue) - Number(so.total))) {
        throw new Error(`unbilled revenue did not clear for this note (${afterShip.unbilled_revenue} -> ${afterDeliver.unbilled_revenue})`);
      }
      if (num0(afterDeliver.cogs) <= 0) throw new Error('COGS still zero after a goods issue');
      if (Number(afterDeliver.gross_margin_pct) >= 100) throw new Error('margin 100% — COGS not deducted');
    });

    await test('Invoice delivery exists: send + notify + printable document (QA run 5 #1)', async () => {
      const invoices = listOf(await request('/v2/finance/ar-invoices'));
      const inv = invoices.filter((a) => String(a.status || '').toUpperCase() !== 'VOID')[0];
      if (!inv) throw new Error('no AR invoice to deliver — the revenue test should have produced one');
      const sent = await request(`/v2/finance/ar-invoices/${inv.id}/send`, {
        method: 'POST',
        body: JSON.stringify({ channel: 'email', to: 'qa.ar@moai.test' })
      });
      if (!sent.success || num0(sent.invoice.send_count) < 1) throw new Error(`send not recorded: ${JSON.stringify(sent).slice(0, 120)}`);
      if (!sent.invoice.sent_at) throw new Error('send did not stamp sent_at');
      const noted = await request(`/v2/finance/ar-invoices/${inv.id}/notify`, { method: 'POST', body: '{}' });
      if (num0(noted.reminder_count) < 1) throw new Error('notify did not record a reminder');
      const printJson = await request(`/v2/finance/ar-invoices/${inv.id}/print?format=json`);
      if (!printJson.invoice || !printJson.issuer) throw new Error('print view is missing the invoice or the issuer block');
      const anonPrint = await fetch(`${BASE_URL}/v2/finance/ar-invoices/${inv.id}/print`);
      if (anonPrint.status !== 401) throw new Error(`print without token returned ${anonPrint.status}, expected 401`);
    });

    await test('Billing profile validates PPN and reports missing fields (QA run 5 #2/#4)', async () => {
      const before = await request('/v2/company/profile');
      if (!before.billing || typeof before.billing.complete !== 'boolean') throw new Error('profile has no billing completeness flag');
      const bad = await expectStatus('/v2/company/profile', 400, {
        method: 'PUT',
        body: JSON.stringify({ ppn_rate: 150 })
      });
      if (bad?.code !== 'PROFILE_BAD_PPN') throw new Error(`expected PROFILE_BAD_PPN, got ${bad?.code}`);
      const saved = await request('/v2/company/profile', {
        method: 'PUT',
        body: JSON.stringify({ legal_name: 'QA BILLING PT', address: 'Jl. QA 1', npwp: '00.000.000.0-000.000', bank_name: 'BCA', bank_account: '0000000000', ppn_enabled: true, ppn_rate: 11 })
      });
      if (saved.billing.complete !== true) throw new Error(`profile still incomplete: ${(saved.billing.missing || []).join(',')}`);
      if (num0(saved.ppn_rate) !== 11) throw new Error(`ppn_rate did not persist (${saved.ppn_rate})`);
    });

    await test('Legacy fractional counted balances can be normalised via the ledger (QA run 5 #5)', async () => {
      const dry = await request('/v2/inventory/normalize-counted?dry_run=true', { method: 'POST', body: '{}' });
      if (dry.dry_run !== true || !Array.isArray(dry.fixes)) throw new Error('normalize-counted did not report a dry run');
      const balances = listOf((await request('/v2/inventory/balances')).products);
      const broken = balances.filter((p) => Math.abs(num0(p.stock_on_hand) - Math.round(num0(p.stock_on_hand))) > 1e-9);
      if (broken.length) throw new Error(`fractional counted stock still present: ${broken.map((p) => `${p.sku}=${p.stock_on_hand}`).join(', ')}`);
    });

    await test('QC action records pass/reject quantities and a timestamp (F2)', async () => {
      const prod = listOf(await request('/v2/master/products')).find((p) => Number(p.cost_price) > 0);
      const po = await request('/v2/scm/purchase-orders', {
        method: 'POST',
        body: JSON.stringify({ supplier_name: 'QA QC QTY', items: [{ sku: prod.sku, qty: 10, unit_price: Number(prod.cost_price) }] })
      });
      const grn = await request('/v2/scm/goods-receipts', {
        method: 'POST', body: JSON.stringify({ po_number: po.po_number, items: [{ sku: prod.sku, qty: 10 }] })
      });
      await request(`/v2/scm/qc-inspections/${grn.gr_number}/action`, {
        method: 'POST', body: JSON.stringify({ action: 'PASS', pass_qty: 8, reject_qty: 2, note: 'QA partial' })
      });
      const insp = listOf(await request('/v2/scm/qc-inspections')).find((q) => q.gr_number === grn.gr_number);
      if (!insp?.inspected_at) throw new Error('inspected_at was not stamped');
      if (Number(insp.pass_qty) !== 8 || Number(insp.reject_qty) !== 2) throw new Error('pass/reject quantities not stored');
      if (String(insp.result).toUpperCase() !== 'PASS') throw new Error('result not stored');
    });

    await test('Deleting a product removes its vendor quotes (F4)', async () => {
      const sku = `QA-ORPHAN-${Date.now()}`;
      await request('/v2/master/products', {
        method: 'POST', body: JSON.stringify({ sku, name: sku, uom: 'UNIT', category: 'COMPONENT', item_type: 'COMPONENT', cost_price: 1000, unit_price: 2000, stock: 1 })
      });
      await request('/v2/scm/vendor-prices', {
        method: 'POST', body: JSON.stringify({ supplier_name: 'QA QUOTE SUPPLIER', sku, price: 1500 })
      });
      const before = listOf(await request('/v2/scm/vendor-prices')).filter((q) => q.sku === sku).length;
      if (before !== 1) throw new Error('quote fixture was not created');
      const del = await request(`/v2/master/products/${sku}`, { method: 'DELETE' });
      if (!del?.deleted) throw new Error('product delete did not report success');
      const after = listOf(await request('/v2/scm/vendor-prices')).filter((q) => q.sku === sku).length;
      if (after !== 0) throw new Error(`${after} orphan quote(s) survived the product delete`);
    });

    await test('Sales order delete voids by default and hard-deletes on demand (F7)', async () => {
      const prod = listOf(await request('/v2/master/products'))[0];
      const so = await request('/v2/outbound/sales-orders', {
        method: 'POST', body: JSON.stringify({ client_name: 'QA VOID CLIENT', items: [{ sku: prod.sku, qty: 1, unit_price: 5000 }] })
      });
      const voided = await request(`/v2/outbound/sales-orders/${so.id}`, { method: 'DELETE' });
      if (!voided?.voided) throw new Error('DELETE did not void the SO');
      const live = listOf(await request('/v2/outbound/sales-orders'));
      if (live.some((x) => x.id === so.id)) throw new Error('voided SO still counted');
      const archived = listOf(await request('/v2/outbound/sales-orders?include_void=true'));
      if (!archived.some((x) => x.id === so.id)) throw new Error('voided SO not in the archive');

      const second = await request('/v2/outbound/sales-orders', {
        method: 'POST', body: JSON.stringify({ client_name: 'QA VOID CLIENT 2', items: [{ sku: prod.sku, qty: 1, unit_price: 5000 }] })
      });
      const hard = await request(`/v2/outbound/sales-orders/${second.id}?hard=true`, { method: 'DELETE' });
      if (!hard?.deleted) throw new Error('hard delete did not report success');
      const gone = listOf(await request('/v2/outbound/sales-orders?include_void=true'));
      if (gone.some((x) => x.id === second.id)) throw new Error('hard-deleted SO still returned');
    });

    // --- QA simulasi KPI (B1..B8) -------------------------------------------
    await test('Movement OUT with positive qty REDUCES stock (direction honoured)', async () => {
      const prods = listOf(await request('/v2/master/products'));
      const p = prods.find((x) => Number(x.stock) > 2) || prods[0];
      const before = Number(p.stock) || 0;
      const out = await request('/v2/inventory/movements', {
        method: 'POST',
        body: JSON.stringify({ sku: p.sku, movement_type: 'OUT', qty: 1, note: 'QA direction' })
      });
      if (Number(out.qty) >= 0) throw new Error('ledger stored a positive qty for an OUT movement');
      const after = listOf(await request('/v2/master/products')).find((x) => x.sku === p.sku);
      if (Number(after.stock) !== before - 1) throw new Error(`stock ${before} -> ${after.stock}, expected ${before - 1}`);
      await request('/v2/inventory/movements', {
        method: 'POST',
        body: JSON.stringify({ sku: p.sku, movement_type: 'IN', qty: 1, note: 'QA direction revert' })
      });
    });

    await test('Movement rejects qty 0, negative qty and unknown type', async () => {
      const p = listOf(await request('/v2/master/products'))[0];
      await expectStatus('/v2/inventory/movements', 400, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: p.sku, movement_type: 'OUT', qty: 0 })
      });
      await expectStatus('/v2/inventory/movements', 400, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: p.sku, movement_type: 'TELEPORT', qty: 1 })
      });
    });

    await test('Negative qty is refused, never abs()-ed (QA R1)', async () => {
      const prod = listOf(await request('/v2/master/products')).find((x) => Number(x.stock) > 1) || listOf(await request('/v2/master/products'))[0];
      const before = Number(prod.stock) || 0;
      const inRes = await expectStatus('/v2/inventory/movements', 400, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: prod.sku, movement_type: 'IN', qty: -3 })
      });
      if (inRes?.code !== 'MOV_BAD_QTY') throw new Error(`IN -3 answered ${inRes?.code}, expected MOV_BAD_QTY`);
      const outRes = await expectStatus('/v2/inventory/movements', 400, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: prod.sku, movement_type: 'OUT', qty: -2 })
      });
      if (outRes?.code !== 'MOV_BAD_QTY') throw new Error(`OUT -2 answered ${outRes?.code}, expected MOV_BAD_QTY`);
      const after = listOf(await request('/v2/master/products')).find((x) => x.sku === prod.sku);
      if (Number(after.stock) !== before) throw new Error(`stock moved on a rejected qty: ${before} -> ${after.stock}`);
    });

    await test('Delivery note: DRAFT → SHIPPED moves stock, DELIVERED issues AR from the SJ', async () => {
      const prods = listOf(await request('/v2/master/products'));
      const p = prods.find((x) => Number(x.stock) > 3 && Number(x.unit_price) > 0) || prods[0];
      const so = await request('/v2/outbound/sales-orders', {
        method: 'POST',
        body: JSON.stringify({
          client_name: 'QA CLIENT SJ',
          items: [{ sku: p.sku, qty: 2, unit_price: Number(p.unit_price) }]
        })
      });
      if (!so?.id) throw new Error('SO not created');
      const expected = 2 * Number(p.unit_price);
      const before = Number(p.stock) || 0;
      const res = await request('/v2/outbound/delivery-notes', {
        method: 'POST',
        body: JSON.stringify({ so_number: so.so_number, driver_name: 'QA Driver' })
      });
      const sj = res.delivery_note;
      if (!sj) throw new Error('delivery note not created');
      if (sj.so_number !== so.so_number) throw new Error(`SJ says ${sj.so_number}, SO is ${so.so_number}`);
      if (sj.client_name !== 'QA CLIENT SJ') throw new Error(`SJ client ${sj.client_name} is not the SO client`);
      if (Number(sj.total) !== expected) throw new Error(`SJ total ${sj.total}, expected ${expected}`);
      const afterDraft = listOf(await request('/v2/master/products')).find((x) => x.sku === p.sku);
      if (Number(afterDraft.stock) !== before) throw new Error(`a DRAFT note already moved stock (${before} -> ${afterDraft.stock})`);

      // DELIVERED cannot be reached straight from DRAFT.
      await expectStatus(`/v2/outbound/delivery-notes/${sj.id}/deliver`, 409, { method: 'POST' });
      await request(`/v2/outbound/delivery-notes/${sj.id}/ship`, { method: 'POST' });
      const afterShip = listOf(await request('/v2/master/products')).find((x) => x.sku === p.sku);
      if (Number(afterShip.stock) !== before - 2) throw new Error(`GI did not reduce stock (${before} -> ${afterShip.stock})`);

      const delivered = await request(`/v2/outbound/delivery-notes/${sj.id}/deliver`, { method: 'POST' });
      if (Number(delivered.invoice?.amount) !== expected) throw new Error(`AR amount ${delivered.invoice?.amount}, expected ${expected}`);
      if (delivered.invoice.id === sj.id) throw new Error('AR invoice reuses the SJ id');
      if (delivered.invoice.sj_number !== sj.sj_number) throw new Error('AR invoice is not linked to the delivery note');
      await expectStatus('/v2/outbound/delivery-notes', 404, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ so_number: 'SO-TIDAK-ADA' })
      });
    });

    await test('Shipping a serialised unit marks its serial SHIPPED', async () => {
      const prods = listOf(await request('/v2/master/products'));
      // Only a SKU that actually has an IN_STOCK serial can be marked SHIPPED by
      // the ship handler; freshly bootstrapped tenants seed serials for a subset
      // of their serialised products, so pick from that subset.
      const serialsNow = listOf(await request('/v2/inventory/serials'));
      const serialisedSkus = new Set(serialsNow
        .filter((s) => String(s.status || 'IN_STOCK').toUpperCase() === 'IN_STOCK')
        .map((s) => s.sku));
      const serialSku = prods.find((p) => p.is_serial && Number(p.stock) > 0 && serialisedSkus.has(p.sku));
      if (!serialSku) {
        console.log('\n   (no serialised stock in this tenant — skipped)');
        return;
      }
      const so = await request('/v2/outbound/sales-orders', {
        method: 'POST', body: JSON.stringify({ client_name: 'QA SERIAL CLIENT', items: [{ sku: serialSku.sku, qty: 1, unit_price: Number(serialSku.unit_price) || 1000 }] })
      });
      const res = await request('/v2/outbound/delivery-notes', {
        method: 'POST', body: JSON.stringify({ so_number: so.so_number })
      });
      const sjNo = res.delivery_note?.sj_number;
      await request(`/v2/outbound/delivery-notes/${res.delivery_note.id}/ship`, { method: 'POST' });
      const serials = listOf(await request('/v2/inventory/serials'));
      const shipped = serials.filter((s) => s.sku === serialSku.sku && String(s.status).toUpperCase() === 'SHIPPED');
      if (!shipped.length) throw new Error('serial was not marked SHIPPED on delivery');
      if (!shipped.some((s) => s.ref_doc_out === sjNo)) throw new Error('serial is not linked to the delivery note');
    });

    await test('VOID documents are excluded from KPIs (unless include_void=true)', async () => {
      const p = listOf(await request('/v2/master/products'))[0];
      const po = await request('/v2/scm/purchase-orders', {
        method: 'POST',
        body: JSON.stringify({ supplier_name: 'QA VOID SUPPLIER', items: [{ sku: p.sku, qty: 1, unit_price: 1000 }] })
      });
      await request(`/v2/scm/purchase-orders/${po.id}`, { method: 'DELETE' });
      const live = listOf(await request('/v2/scm/purchase-orders'));
      if (live.some((x) => x.id === po.id)) throw new Error('VOID PO still counted in the KPI list');
      const all = listOf(await request('/v2/scm/purchase-orders?include_void=true'));
      const archived = all.find((x) => x.id === po.id);
      if (!archived) throw new Error('include_void=true does not return the voided PO');
      // QA R3: the voided document must stay auditable, not vanish.
      if (String(archived.status).toUpperCase() !== 'VOID') throw new Error(`archived PO status is ${archived.status}, expected VOID`);
      if (!archived.voided_at) throw new Error('archived PO has no voided_at timestamp');
      if (!(Number(archived.total) > 0)) throw new Error('archived PO lost its total');
    });

    await test('Supplier on_time_rate persists (PUT whitelist)', async () => {
      const created = await request('/v2/master/suppliers', {
        method: 'POST', body: JSON.stringify({ name: `QA OTIF ${Date.now()}`, lead_time_days: 5 })
      });
      await request(`/v2/master/suppliers/${created.id}`, {
        method: 'PUT', body: JSON.stringify({ on_time_rate: '96%' })
      });
      const row = listOf(await request('/v2/master/suppliers')).find((s) => s.id === created.id);
      if (String(row?.on_time_rate) !== '96%') throw new Error(`on_time_rate not stored (got ${row?.on_time_rate})`);
    });

    await test('QC gate: GRN creates an inspection, release is one-shot, status PUT is blocked', async () => {
      const p = listOf(await request('/v2/master/products')).find((x) => Number(x.cost_price) > 0);
      const po = await request('/v2/scm/purchase-orders', {
        method: 'POST',
        body: JSON.stringify({ supplier_name: 'QA QC SUPPLIER', items: [{ sku: p.sku, qty: 2, unit_price: Number(p.cost_price) }] })
      });
      const grn = await request('/v2/scm/goods-receipts', {
        method: 'POST', body: JSON.stringify({ po_number: po.po_number, items: [{ sku: p.sku, qty: 2 }] })
      });
      if (!grn.qc_inspection?.id) throw new Error('GRN did not create a QC inspection record');
      await expectStatus(`/v2/scm/goods-receipts/${grn.id}`, 400, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'QC_RELEASED' })
      });
      await request(`/v2/scm/qc-inspections/${grn.gr_number}/action`, {
        method: 'POST', body: JSON.stringify({ action: 'PASS' })
      });
      const inspections = listOf(await request('/v2/scm/qc-inspections')).filter((q) => q.gr_number === grn.gr_number);
      if (!inspections.length || inspections[0].status !== 'PASSED') throw new Error('inspection not recorded as PASSED');
      await expectStatus(`/v2/scm/qc-inspections/${grn.gr_number}/action`, 409, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'PASS' })
      });
    });

    await test('Assembly honours qty and blocks a build without components', async () => {
      const boms = listOf(await request('/v2/assembly/boms'));
      const bom = boms.find((b) => Array.isArray(b.components) && b.components.length);
      if (!bom) throw new Error('no BOM to test');
      const target = bom.target_sku || bom.output_sku;
      await expectStatus('/v2/assembly/orders', 409, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_sku: target, qty: 999999 })
      });
      const ok = await request('/v2/assembly/orders', {
        method: 'POST', body: JSON.stringify({ target_sku: target, qty: 1 })
      });
      if (Number(ok.qty_to_build) !== 1) throw new Error(`qty_to_build stored as ${ok.qty_to_build}`);
    });

    await test('POST /assembly/orders/:id/complete consumes components, books FG at HPP and creates one SN per unit (QA 3.2)', async () => {
      const boms = listOf(await request('/v2/assembly/boms'));
      const bom = boms.find((b) => Array.isArray(b.components) && b.components.length);
      if (!bom) throw new Error('no BOM to test');
      const target = bom.target_sku || bom.output_sku;
      const before = listOf(await request('/v2/master/products'));
      const compStock = {};
      (bom.components || []).forEach((c) => {
        const sku = c.component_sku || c.sku;
        compStock[sku] = Number(before.find((p) => p.sku === sku)?.stock) || 0;
      });
      const fgBefore = Number(before.find((p) => p.sku === target)?.stock) || 0;

      const order = await request('/v2/assembly/orders', {
        method: 'POST',
        body: JSON.stringify({ target_sku: target, qty: 1 })
      });
      const done = await request(`/v2/assembly/orders/${order.id}/complete`, { method: 'POST' });
      if (!done?.order) throw new Error('POST /complete is not implemented (404 in the bundle)');
      if (String(done.order.status).toUpperCase() !== 'COMPLETED') throw new Error('order not COMPLETED');
      if (!(Number(done.hpp_unit) > 0)) throw new Error('finished good HPP was not rolled up');

      const after = listOf(await request('/v2/master/products'));
      const countedUom = ['UNIT', 'PCS', 'PC', 'EA', 'SET', 'BOX', 'PACK', 'BATCH'];
      (bom.components || []).forEach((c) => {
        const sku = c.component_sku || c.sku;
        const scrap = Number(c.scrap_pct) || 0;
        const prod = after.find((p) => p.sku === sku);
        const uom = String(prod?.uom || '').toUpperCase();
        const counted = !uom || countedUom.includes(uom) || Boolean(prod?.is_serial);
        const raw = Number(c.qty) * (1 + scrap / 100);
        // QA R2: counted units are consumed whole (ceil), so stock never ends in
        // decimals like 7,98 after a 1% scrap allowance.
        const expected = counted ? Math.ceil(raw) : Math.round(raw * 1000) / 1000;
        const now = Number(prod?.stock) || 0;
        const used = Math.round((compStock[sku] - now) * 1000) / 1000;
        if (used !== expected) throw new Error(`component ${sku} consumed ${used}, expected ${expected} (scrap ${scrap}%, counted=${counted})`);
        if (counted && !Number.isInteger(now)) throw new Error(`component ${sku} stock is fractional (${now}) after a counted-unit build`);
      });
      const fgAfter = Number(after.find((p) => p.sku === target)?.stock) || 0;
      if (fgAfter !== fgBefore + 1) throw new Error(`finished good stock ${fgBefore} -> ${fgAfter}, expected +1`);
      if (!(Number(after.find((p) => p.sku === target)?.cost_price) > 0)) throw new Error('FG cost_price is 0 — margin KPI would report 100%');

      const serials = listOf(await request('/v2/inventory/serials'))
        .filter((s) => s.sku === target && s.ref_doc === order.assembly_number);
      if (serials.length !== 1) throw new Error(`${serials.length} serials for a qty-1 build, expected exactly 1`);

      await expectStatus(`/v2/assembly/orders/${order.id}/complete`, 409, { method: 'POST' });
    });

    await test('Serials cannot be registered without a document (QA 4.5)', async () => {
      const p = listOf(await request('/v2/master/products'))[0];
      await expectStatus('/v2/inventory/serials', 404, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: 'TIDAK-ADA-SKU', serial_no: `SN-X-${Date.now()}`, ref_doc: 'GRN-X' })
      });
      await expectStatus('/v2/inventory/serials', 400, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: p.sku, serial_no: `SN-NOREF-${Date.now()}` })
      });
      await expectStatus('/v2/inventory/serials', 404, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sku: p.sku, serial_no: `SN-BADREF-${Date.now()}`, ref_doc: 'GRN-PALSU-9999' })
      });
    });

    await test('Pick task lifecycle: operator + picked_qty recorded, productivity follows (QA 3.3)', async () => {
      const prods = listOf(await request('/v2/master/products'));
      const p = prods.find((x) => Number(x.stock) >= 4) || prods[0];
      const picker = `QA Picker ${Date.now() % 100000}`;

      // Unknown SKU, impossible quantity and an oversize pick are refused.
      await expectStatus('/v2/outbound/pick-tasks', 404, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product_sku: 'SKU-TIDAK-ADA', qty: 1, picked_by: picker })
      });
      await expectStatus('/v2/outbound/pick-tasks', 400, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product_sku: p.sku, qty: 0, picked_by: picker })
      });
      await expectStatus('/v2/outbound/pick-tasks', 409, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product_sku: p.sku, qty: Number(p.stock) + 1000, picked_by: picker })
      });

      const created = await request('/v2/outbound/pick-tasks', {
        method: 'POST',
        body: JSON.stringify({ product_sku: p.sku, qty: 4, picked_by: picker })
      });
      const task = created.pick_task;
      if (!task) throw new Error('pick task not created');
      if (String(task.status).toUpperCase() !== 'IN_PROGRESS') throw new Error(`task created as ${task.status}, expected IN_PROGRESS`);
      if (Number(task.picked_qty) !== 0) throw new Error('picked_qty should start at 0');
      if (task.picked_by !== picker) throw new Error(`operator stored as ${task.picked_by}`);

      await expectStatus(`/v2/outbound/pick-tasks/${task.id}/complete`, 400, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ picked_qty: 99 })
      });

      const done = await request(`/v2/outbound/pick-tasks/${task.id}/complete`, {
        method: 'POST', body: JSON.stringify({ picked_qty: 3 })
      });
      if (String(done.pick_task.status).toUpperCase() !== 'COMPLETED') throw new Error('task not COMPLETED');
      if (Number(done.pick_task.picked_qty) !== 3) throw new Error(`picked_qty ${done.pick_task.picked_qty}, expected 3`);
      if (!done.pick_task.completed_at) throw new Error('completed_at missing');
      await expectStatus(`/v2/outbound/pick-tasks/${task.id}/complete`, 409, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ picked_qty: 1 })
      });

      await request('/v2/outbound/pack-tasks', {
        method: 'POST',
        body: JSON.stringify({ packed_by: 'QA Packer', packed_boxes: 3 })
      });
      const perf = await request('/v2/managerial/worker-performance');
      if (!perf || typeof perf !== 'object' || Array.isArray(perf)) throw new Error('aggregator did not return an object');
      if (!Array.isArray(perf.workers) || !perf.workers.length) throw new Error('no workers aggregated');
      const row = perf.workers.find((w) => w.worker_name === picker);
      if (!row) throw new Error(`pick task of ${picker} is missing from the aggregate`);
      if (Number(row.picked_qty) < 3) throw new Error(`picked_qty ${row.picked_qty}, expected at least 3`);
      const packer = perf.workers.find((w) => w.worker_name === 'QA Packer');
      // The suite tenant is reused across runs, so boxes accumulate.
      if (!packer || Number(packer.packed_boxes) < 3) throw new Error(`pack task was not aggregated (${packer?.packed_boxes})`);
      if (!Array.isArray(perf.by_day) || !perf.by_day.length) throw new Error('by_day breakdown missing');
      if (!(Number(perf.totals?.tasks_done) >= 2)) throw new Error('totals.tasks_done is empty');
    });

    await test('PO total_amount is computed by the server, not taken from the body (QA 2.1)', async () => {
      const p = listOf(await request('/v2/master/products')).find((x) => Number(x.cost_price) > 0);
      const po = await request('/v2/scm/purchase-orders', {
        method: 'POST',
        body: JSON.stringify({ supplier_name: 'QA TOTAL SUPPLIER', total: 0, total_amount: 0, items: [{ sku: p.sku, qty: 3, unit_price: 1000 }] })
      });
      if (Number(po.total_amount) !== 3000) throw new Error(`total_amount ${po.total_amount}, expected 3000`);
      if (Number(po.total) !== 3000) throw new Error(`total ${po.total}, expected 3000`);
    });

    await test('SO status cannot be forced to COMPLETED/DELIVERED by hand (QA 4.3)', async () => {
      const p = listOf(await request('/v2/master/products')).find((x) => Number(x.unit_price) > 0);
      const so = await request('/v2/outbound/sales-orders', {
        method: 'POST', body: JSON.stringify({ client_name: 'QA STATE CLIENT', items: [{ sku: p.sku, qty: 1, unit_price: Number(p.unit_price) }] })
      });
      await expectStatus(`/v2/outbound/sales-orders/${so.id}/status`, 409, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'COMPLETED' })
      });
      await expectStatus(`/v2/outbound/sales-orders/${so.id}`, 409, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'DELIVERED' })
      });
      const held = await request(`/v2/outbound/sales-orders/${so.id}/status`, {
        method: 'PATCH', body: JSON.stringify({ status: 'ON_HOLD' })
      });
      if (String(held.status).toUpperCase() !== 'ON_HOLD') throw new Error('manual statuses are no longer allowed');
    });

    await test('Delivery note status only moves through pick/ship/deliver (QA 4.3)', async () => {
      const p = listOf(await request('/v2/master/products')).find((x) => Number(x.stock) > 2 && Number(x.unit_price) > 0);
      const so = await request('/v2/outbound/sales-orders', {
        method: 'POST', body: JSON.stringify({ client_name: 'QA SJ STATE', items: [{ sku: p.sku, qty: 1, unit_price: Number(p.unit_price) }] })
      });
      const created = await request('/v2/outbound/delivery-notes', { method: 'POST', body: JSON.stringify({ so_number: so.so_number }) });
      const sj = created.delivery_note;
      await expectStatus(`/v2/outbound/delivery-notes/${sj.id}`, 409, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'DELIVERED' })
      });
      const picked = await request(`/v2/outbound/delivery-notes/${sj.id}/pick`, { method: 'POST' });
      if (String(picked.delivery_note.status).toUpperCase() !== 'PICKED') throw new Error('pick did not advance the note');
      await expectStatus(`/v2/outbound/delivery-notes/${sj.id}/deliver`, 409, { method: 'POST' });
    });

    await test('Tenant scope follows the session, not ?company_name', async () => {
      const rows = listOf(await request('/v2/master/products?company_name=MECHANIC%20JAYA', {
        headers: { 'X-Company': 'MECHANIC JAYA' }
      }));
      const own = String(sessionCompany || '').toUpperCase();
      const foreign = rows.filter((r) => r.company_name && String(r.company_name).toUpperCase() !== own);
      if (foreign.length) throw new Error(`leaked ${foreign.length} rows from another tenant`);
    });

    await test('P&L and executive dashboard share one margin basis', async () => {
      const pnl = await request('/v2/managerial/pnl');
      const exec = await request('/v2/managerial/executive-dashboard');
      if (pnl.gross_margin_pct === undefined) throw new Error('pnl does not expose gross_margin_pct');
      if (Number(exec.gross_margin_pct) !== Number(pnl.gross_margin_pct)) {
        throw new Error(`margin differs: exec ${exec.gross_margin_pct} vs pnl ${pnl.gross_margin_pct}`);
      }
      if (Number(exec.total_sales_revenue) !== Number(pnl.gross_revenue)) {
        throw new Error(`revenue differs: exec ${exec.total_sales_revenue} vs pnl ${pnl.gross_revenue}`);
      }
      if (Number(pnl.gross_margin_pct) === 15) throw new Error('margin is still the hardcoded 15%');
    });

    await test('Valuation agrees across endpoints in one batch (drift < 0.5%)', async () => {
      const [products, balances, exec] = await Promise.all([
        request('/v2/master/products'),
        request('/v2/inventory/balances'),
        request('/v2/managerial/executive-dashboard'),
      ]);
      const fromMaster = (Array.isArray(products) ? products : []).reduce((a, p) => a + Number(p.cost_price) * Number(p.stock ?? p.stock_on_hand ?? 0), 0);
      const fromBalances = Number(balances?.total_valuation) || 0;
      const fromExec = Number(exec?.total_warehouse_valuation) || 0;
      const values = [fromMaster, fromBalances, fromExec].filter((v) => v > 0);
      if (values.length < 2) throw new Error('not enough valuation sources to compare');
      const max = Math.max(...values);
      const min = Math.min(...values);
      const drift = ((max - min) / max) * 100;
      if (drift > 0.5) {
        throw new Error(`valuation drift ${drift.toFixed(2)}% (${values.map((v) => v.toLocaleString('id-ID')).join(' vs ')}) — store is not a single snapshot`);
      }
    });

    // 6. Team directory (tenant-scoped, previously Supabase-only)
    await test('POST /company-users (add member)', async () => {
      const email = `qa.team.${Date.now()}@kompakom.co.id`;
      const data = await request('/company-users', {
        method: 'POST',
        body: JSON.stringify({ user_email: email, role: 'Viewer' })
      });
      const created = Array.isArray(data) ? data[0] : data;
      if (!created?.id) throw new Error('created member has no id');
      if (created.role !== 'Viewer') throw new Error('role not persisted');
      createdUserId = created.id;
    });

    await test('GET /company-users lists the new member', async () => {
      const rows = listOf(await request('/company-users'));
      if (!rows.some(u => u.id === createdUserId)) throw new Error('member not listed');
    });

    await test('POST /company-users duplicate → 409', async () => {
      const rows = listOf(await request('/company-users'));
      const me = rows.find(u => u.id === createdUserId);
      await expectStatus('/company-users', 409, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_email: me.user_email, role: 'Viewer' })
      });
    });

    await test('DELETE /company-users/:id removes the member', async () => {
      await request(`/company-users/${createdUserId}`, { method: 'DELETE' });
      const rows = listOf(await request('/company-users'));
      if (rows.some(u => u.id === createdUserId)) throw new Error('member still listed');
      createdUserId = null;
    });

    // 7. Inbound Return — validation + ledger integrity (QA Round 4 §7.1/§7.2)
    const products = listOf(await request('/v2/master/products'));
    const sample = products.find(p => Number(p.cost_price) > 0) || products[0];

    await test('POST /v2/scm/rtv without SKU → 400 (server-side validation)', async () => {
      await expectStatus('/v2/scm/rtv', 400, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item_name: 'no sku here', qty: 1 })
      });
    });

    await test('POST /v2/scm/rtv with qty 0 → 400', async () => {
      await expectStatus('/v2/scm/rtv', 400, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ product_sku: sample?.sku, qty: 0 })
      });
    });

    await test('POST /v2/scm/rtv creates a valued DRAFT (refund = qty × cost)', async () => {
      const data = await request('/v2/scm/rtv', {
        method: 'POST',
        body: JSON.stringify({ product_sku: sample.sku, qty: 2, reason: 'QA suite' })
      });
      const rtv = data?.rtv || data;
      if (!rtv?.id) throw new Error('rtv not created');
      if (rtv.status !== 'DRAFT') throw new Error(`expected DRAFT, got ${rtv.status}`);
      if (Number(rtv.unit_cost) <= 0) throw new Error('unit_cost not valued');
      if (Number(rtv.refund_amount) !== Number(rtv.unit_cost) * 2) throw new Error('refund_amount mismatch');
      createdRtvId = rtv.id;
    });

    await test('POST /v2/scm/rtv/:id/ship posts RTV_OUT + credit note', async () => {
      const data = await request(`/v2/scm/rtv/${createdRtvId}/ship`, { method: 'POST' });
      if (!data?.success) throw new Error('ship failed');
      if (data?.movement?.movement_type !== 'RTV_OUT') throw new Error('no RTV_OUT movement');
      if (Number(data.movement.qty) >= 0) throw new Error('RTV_OUT qty must be negative');
      if (!data?.rtv?.credit_note_no) throw new Error('credit note not issued');
    });

    await test('Credit note reduces the linked AP bill (PO → GRN → QC → RTV)', async () => {
      // Build the chain instead of assuming leftovers: an AP bill only appears
      // after a QC release, and the credit note must reference that PO.
      const prod = products.find((p) => Number(p.cost_price) > 0) || products[0];
      const po = await request('/v2/scm/purchase-orders', {
        method: 'POST',
        body: JSON.stringify({
          supplier_name: 'QA SUPPLIER CREDIT',
          items: [{ sku: prod.sku, qty: 3, unit_price: Number(prod.cost_price) }]
        })
      });
      if (!po?.po_number) throw new Error('PO not created');

      const grn = await request('/v2/scm/goods-receipts', {
        method: 'POST',
        body: JSON.stringify({ po_number: po.po_number, items: [{ sku: prod.sku, qty: 3 }] })
      });
      if (!grn?.id) throw new Error('GRN not created');

      const released = await request(`/v2/scm/qc-inspections/${grn.gr_number}/action`, {
        method: 'POST',
        body: JSON.stringify({ action: 'PASS' })
      });
      if (!released?.ap_bill) throw new Error('QC release did not create an AP bill');

      const bill = (listOf(await request('/v2/finance/ap-bills')).find((b) => b.po_number === po.po_number));
      if (!bill) throw new Error('AP bill not linked to the PO');

      const rtv = await request('/v2/scm/rtv', {
        method: 'POST',
        body: JSON.stringify({ product_sku: prod.sku, qty: 1, po_number: po.po_number, reason: 'QA credit note' })
      });
      const rtvRow = rtv?.rtv || rtv;
      const shipped = await request(`/v2/scm/rtv/${rtvRow.id}/ship`, { method: 'POST' });
      if (!shipped?.ap_bill) throw new Error('credit note did not match the AP bill');
      if (Number(shipped.ap_bill.credit_applied) <= 0) throw new Error('credit_applied not recorded');
      if (!Array.isArray(shipped.ap_bill.credits) || !shipped.ap_bill.credits.length) throw new Error('credit ledger missing on the bill');
      if (Number(shipped.ap_bill.amount) >= Number(bill.amount)) throw new Error('bill amount was not reduced by the credit note');
    });

    // 8. Atomic RPC endpoints
    await test('POST /v2/rpc/post-grn (Atomic GRN Inbound & AP Bill RPC)', async () => {
      const data = await request('/v2/rpc/post-grn', {
        method: 'POST',
        body: JSON.stringify({ gr_id: 'grn-test-01', actor: '00000000-0000-0000-0000-000000000001' })
      });
      if (!data.success || data.status !== 'POSTED') throw new Error('Failed to post GRN via RPC');
    });

    await test('POST /v2/rpc/execute-assembly (Atomic BOM Assembly Roll-up RPC)', async () => {
      const data = await request('/v2/rpc/execute-assembly', {
        method: 'POST',
        body: JSON.stringify({ asm_id: 'asm-test-01', actor: '00000000-0000-0000-0000-000000000001' })
      });
      if (!data.success || data.status !== 'COMPLETED') throw new Error('Failed to execute assembly via RPC');
    });

    await test('POST /v2/rpc/transfer-stock (Atomic Bin Transfer RPC)', async () => {
      const data = await request('/v2/rpc/transfer-stock', {
        method: 'POST',
        body: JSON.stringify({ trf_id: 'trf-test-01', actor: '00000000-0000-0000-0000-000000000001' })
      });
      if (!data.success || data.status !== 'RECEIVED') throw new Error('Failed to transfer stock via RPC');
    });

    // 9. Master data CRUD lifecycle
    for (const ent of [
      { p: 'brands', label: 'Brand', create: { name: `CRUD Brand ${Date.now()}`, description: 'tmp' }, upd: { name: `CRUD Brand U ${Date.now()}`, description: 'updated' } },
      { p: 'suppliers', label: 'Supplier', create: { name: `PT CRUD Supplier ${Date.now()}`, lead_time_days: 9 }, upd: { lead_time_days: 21 } },
      { p: 'clients', label: 'Client', create: { name: `PT CRUD Client ${Date.now()}`, credit_limit: 1000000 }, upd: { credit_limit: 2500000 } }
    ]) {
      await test(`CRUD /v2/master/${ent.p} (create → update → archive → restore → hard delete)`, async () => {
        const baseline = (await (await rawCall(`/v2/master/${ent.p}`)).json()).length;

        const created = await (await rawCall(`/v2/master/${ent.p}`, { method: 'POST', body: JSON.stringify(ent.create) })).json();
        if (!created.id) throw new Error('create failed');
        const id = created.id;

        const updRes = await rawCall(`/v2/master/${ent.p}/${id}`, { method: 'PUT', body: JSON.stringify(ent.upd) });
        if (updRes.status !== 200) throw new Error(`update expected 200, got ${updRes.status}`);
        const upd = await updRes.json();
        if (!upd.updated_at) throw new Error('update did not stamp updated_at');
        for (const [k, v] of Object.entries(ent.upd)) {
          if (upd[k] !== v) throw new Error(`update did not persist ${k}=${v} (got ${upd[k]})`);
        }

        if ((await rawCall(`/v2/master/${ent.p}/nope-xyz`, { method: 'PUT', body: JSON.stringify(ent.upd) })).status !== 404) {
          throw new Error('update unknown id should be 404');
        }
        if ((await rawCall(`/v2/master/${ent.p}/${id}`, { method: 'PUT', body: JSON.stringify({ name: '   ' }) })).status !== 400) {
          throw new Error('update blank name should be 400');
        }

        const delRes = await rawCall(`/v2/master/${ent.p}/${id}`, { method: 'DELETE' });
        if (delRes.status !== 200) throw new Error(`delete expected 200, got ${delRes.status}`);
        const del = await delRes.json();
        if (del.archived !== true) throw new Error('delete should archive by default');
        if ((await (await rawCall(`/v2/master/${ent.p}`)).json()).length !== baseline) throw new Error('archived row still listed');
        if ((await (await rawCall(`/v2/master/${ent.p}?include_archived=true`)).json()).length !== baseline + 1) {
          throw new Error('include_archived did not surface the archived row');
        }

        const resRes = await rawCall(`/v2/master/${ent.p}/${id}/restore`, { method: 'POST', body: '{}' });
        if (resRes.status !== 200) throw new Error(`restore expected 200, got ${resRes.status}`);
        if ((await (await rawCall(`/v2/master/${ent.p}`)).json()).length !== baseline + 1) throw new Error('restored row not listed');

        const hardRes = await rawCall(`/v2/master/${ent.p}/${id}?hard=true`, { method: 'DELETE' });
        if (hardRes.status !== 200) throw new Error(`hard delete expected 200, got ${hardRes.status}`);
        if ((await (await rawCall(`/v2/master/${ent.p}`)).json()).length !== baseline) throw new Error('hard delete did not remove the row');

        if ((await rawCall(`/v2/master/${ent.p}/nope-xyz`, { method: 'DELETE' })).status !== 404) throw new Error('delete unknown should be 404');
        if ((await rawCall(`/v2/master/${ent.p}/nope-xyz/restore`, { method: 'POST', body: '{}' })).status !== 404) throw new Error('restore unknown should be 404');
      });
    }

    // 9b. Master data: create warehouse/zone + single-record product update
    await test('POST /v2/master/warehouses & /zones (create hierarchy)', async () => {
      const ts = Date.now();
      const whRes = await rawCall('/v2/master/warehouses', { method: 'POST', body: JSON.stringify({ name: `CRUD WH ${ts}`, address: 'Jl. Test', capacity: 50 }) });
      if (whRes.status !== 201) throw new Error(`warehouse create expected 201, got ${whRes.status}`);
      const wh = await whRes.json();
      if (!wh.id || !wh.code) throw new Error('warehouse id/code missing');
      if (!wh.company_name) throw new Error('warehouse not scoped to a company');

      const dup = await rawCall('/v2/master/warehouses', { method: 'POST', body: JSON.stringify({ name: `CRUD WH ${ts}` }) });
      if (dup.status !== 409) throw new Error(`duplicate warehouse name should be 409, got ${dup.status}`);
      const blank = await rawCall('/v2/master/warehouses', { method: 'POST', body: JSON.stringify({ name: '   ' }) });
      if (blank.status !== 400) throw new Error(`blank warehouse name should be 400, got ${blank.status}`);

      const znRes = await rawCall('/v2/master/zones', { method: 'POST', body: JSON.stringify({ name: `CRUD ZN ${ts}`, warehouse_id: wh.id }) });
      if (znRes.status !== 201) throw new Error(`zone create expected 201, got ${znRes.status}`);
      const zn = await znRes.json();
      if (zn.warehouse_id !== wh.id || !zn.code) throw new Error('zone not linked to warehouse / code missing');

      const noWh = await rawCall('/v2/master/zones', { method: 'POST', body: JSON.stringify({ name: `CRUD ZN NO WH ${ts}` }) });
      if (noWh.status !== 400) throw new Error(`zone without warehouse_id should be 400, got ${noWh.status}`);
      const badWh = await rawCall('/v2/master/zones', { method: 'POST', body: JSON.stringify({ name: `CRUD ZN BAD ${ts}`, warehouse_id: 'wh-tidak-ada' }) });
      if (badWh.status !== 400) throw new Error(`zone with unknown warehouse should be 400, got ${badWh.status}`);

      const listed = await (await rawCall('/v2/master/zones')).json();
      if (!listed.some(z => z.id === zn.id)) throw new Error('created zone not returned by GET /zones');

      await rawCall(`/v2/master/zones/${zn.id}?hard=true`, { method: 'DELETE' });
      await rawCall(`/v2/master/warehouses/${wh.id}?hard=true`, { method: 'DELETE' });
    });

    await test('PUT /v2/master/products/:id (single-record update)', async () => {
      const ts = Date.now();
      const sku = `CRUD-PROD-${ts}`;
      const created = await request('/v2/master/products', {
        method: 'POST',
        body: JSON.stringify({ sku, name: `Produk CRUD ${ts}`, category: 'Hardware', brand: 'TestBrand', uom: 'PCS', unit_price: 1000, cost_price: 400, stock: 3, reorder_point: 2 })
      });
      if (!created.id) throw new Error('product create failed');
      const id = created.id;

      const updRes = await rawCall(`/v2/master/products/${id}`, { method: 'PUT', body: JSON.stringify({ name: `Produk CRUD EDIT ${ts}`, unit_price: '2750', reorder_point: 7 }) });
      if (updRes.status !== 200) throw new Error(`product update expected 200, got ${updRes.status}`);
      const upd = await updRes.json();
      if (upd.name !== `Produk CRUD EDIT ${ts}`) throw new Error('name not updated');
      if (Number(upd.unit_price) !== 2750) throw new Error('unit_price not coerced to number');
      if (upd.sku !== sku || upd.brand !== 'TestBrand') throw new Error('untouched fields were not preserved');

      const ops = await (await rawCall('/v2/master/operational')).json();
      const opRow = (Array.isArray(ops) ? ops : ops.data || []).find(o => o.sku === sku);
      if (!opRow || Number(opRow.reorder_point) !== 7) throw new Error('reorder_point not mirrored to product_operational');

      if ((await rawCall('/v2/master/products/nope-xyz', { method: 'PUT', body: JSON.stringify({ name: 'x' }) })).status !== 404) throw new Error('update unknown product should be 404');
      if ((await rawCall(`/v2/master/products/${id}`, { method: 'PUT', body: JSON.stringify({ name: '   ' }) })).status !== 400) throw new Error('blank product name should be 400');

      const second = await request('/v2/master/products', {
        method: 'POST',
        body: JSON.stringify({ sku: `${sku}-B`, name: 'Produk CRUD B', category: 'Hardware' })
      });
      if ((await rawCall(`/v2/master/products/${second.id}`, { method: 'PUT', body: JSON.stringify({ sku }) })).status !== 409) throw new Error('duplicate SKU on update should be 409');

      await rawCall(`/v2/master/products/${second.id}?hard=true`, { method: 'DELETE' });
      await rawCall(`/v2/master/products/${id}?hard=true`, { method: 'DELETE' });
      const after = await (await rawCall('/v2/master/products')).json();
      if (after.some(p => p.id === id || p.id === second.id)) throw new Error('test products left behind after delete');
    });

    // 10. Cleanup test order
    if (createdOrderId) {
      await test(`DELETE /orders/:id (Cleanup Test Order ${createdOrderId})`, async () => {
        const data = await request(`/orders/${createdOrderId}`, { method: 'DELETE' });
        if (!data.success) throw new Error('Failed to delete test order');
      });
    }

  } finally {
    if (spawnedServer) {
      spawnedServer.kill();
    }
  }

  console.log(`\n====================================================`);
  console.log(`📊 Test Summary:`);
  console.log(`   Total Tests:  ${passedTests + failedTests}`);
  console.log(`   Passed:       ${passedTests} ✅`);
  console.log(`   Failed:       ${failedTests} ❌`);
  console.log(`====================================================`);

  if (failedTests > 0) {
    process.exit(1);
  }
}

process.on('SIGINT', () => {
  if (spawnedServer) spawnedServer.kill();
  process.exit(1);
});
process.on('SIGTERM', () => {
  if (spawnedServer) spawnedServer.kill();
  process.exit(1);
});

runSuite().catch(err => {
  console.error('\nFatal error executing test suite:', err);
  if (spawnedServer) spawnedServer.kill();
  process.exit(1);
});
