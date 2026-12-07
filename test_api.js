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
  if (res.status !== expected) {
    const body = await res.text();
    throw new Error(`expected HTTP ${expected}, got ${res.status}: ${body.slice(0, 160)}`);
  }
}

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

    await test('POST /auth/demo issues a signed moai_sess_ session', async () => {
      const res = await fetch(`${BASE_URL}/auth/demo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      if (!res.ok) throw new Error(`demo login failed: HTTP ${res.status}`);
      const data = await res.json();
      token = data?.session?.token;
      if (!token || !token.startsWith('moai_sess_')) throw new Error('token is not signed by the server');
      if (!data?.session?.user?.user_metadata?.company_name) throw new Error('session has no company_name');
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

    await test('Credit note reduces the linked AP bill (when a bill exists)', async () => {
      const bills = listOf(await request('/v2/finance/ap-bills'));
      if (!bills.length) {
        console.log('\n   (no AP bill in this tenant — credit-note reduction not exercised)');
        return;
      }
      const credited = bills.find(b => Number(b.credit_applied) > 0);
      if (!credited) throw new Error('AP bill exists but credit_applied was never recorded');
      if (!Array.isArray(credited.credits) || !credited.credits.length) throw new Error('credit ledger missing on the bill');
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
