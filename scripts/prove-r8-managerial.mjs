#!/usr/bin/env node
// Proof for QA Modul 6 (Managerial): the page must read the server's P&L, not a
// frontend rule, and the worker tables must map workers vs by_day correctly.
// usage: node scripts/prove-r8-managerial.mjs http://127.0.0.1:8090/api
const base = (process.argv[2] || 'http://127.0.0.1:8090/api').replace(/\/$/, '');
const stamp = Date.now().toString(36).toUpperCase();
let pass = 0;
let fail = 0;
let token = null;

const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

async function call(method, path, body, tok = token) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

const lock = (v) => Number(v || 0);
const day = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10);
};

const run = async () => {
  const company = `QA MGR ${stamp}`;
  const email = `qa.mgr.${stamp.toLowerCase()}@moai.test`;
  const password = `Qa!${stamp}`;
  const reg = await call('POST', '/auth/register', { email, password, company_name: company, name: 'QA MGR' });
  console.log(`tenant: ${company} · ${email} · ${password} (untuk verifikasi UI)`);
  token = reg.json?.session?.token || reg.json?.token;
  check('Tenant QA dibuat', Boolean(token), `HTTP ${reg.status}`);
  if (!token) return finish();

  const partSku = `MGR-PART-${stamp}`;
  const fgSku = `MGR-FG-${stamp}`;
  await call('POST', '/v2/master/products', { sku: partSku, name: 'Komponen MGR', uom: 'UNIT', stock: 20, cost_price: 400000, category: 'QA6' });
  await call('POST', '/v2/master/products', { sku: fgSku, name: 'Rakitan MGR', uom: 'UNIT', stock: 20, cost_price: 1000000, unit_price: 2000000, category: 'QA6' });

  // Work that produces worker rows + a delivery that produces revenue/COGS.
  await call('POST', '/v2/outbound/pick-tasks', { product_sku: fgSku, qty: 2, picked_by: 'Bambang QA' });
  const picks = await call('GET', '/v2/outbound/pick-tasks');
  const pickId = (picks.json || []).find((p) => p.product_sku === fgSku)?.id;
  if (pickId) await call('POST', `/v2/outbound/pick-tasks/${pickId}/complete`, { picked_qty: 2 });

  await call('POST', '/v2/assembly/boms', {
    target_sku: `MGR-ASM-${stamp}`, target_name: 'Rakitan MGR', output_sku: `MGR-ASM-${stamp}`,
    labor_cost: 100000, overhead_cost: 50000,
    components: [{ component_sku: partSku, qty: 1, scrap_pct: 0 }]
  });
  const asm = await call('POST', '/v2/assembly/orders', { target_sku: `MGR-ASM-${stamp}`, qty_to_build: 1, created_by: 'Bambang QA' });
  if (asm.json?.id) await call('POST', `/v2/assembly/orders/${asm.json.id}/complete`, {});

  const so = await call('POST', '/v2/outbound/sales-orders', {
    client_name: 'MGR CLIENT', items: [{ sku: fgSku, qty: 2, unit_price: 2000000 }]
  });
  const soBody = so.json?.so || so.json;
  const dn = await call('POST', '/v2/outbound/delivery-notes', { so_number: soBody?.so_number });
  const sj = dn.json?.delivery_note || dn.json?.sj || dn.json;
  await call('POST', `/v2/outbound/delivery-notes/${sj?.id}/ship`, {});
  await call('POST', `/v2/outbound/delivery-notes/${sj?.id}/deliver`, {});

  // 1) P&L comes from the ledger: revenue = DELIVERED note, COGS = GI × cost.
  let r = await call('GET', '/v2/managerial/pnl');
  const pnl = r.json || {};
  check('P&L revenue follows the DELIVERED note, not the sales order list',
    lock(pnl.gross_revenue) === 4000000 && pnl.revenue_basis === 'delivery_notes_delivered',
    `revenue=${pnl.gross_revenue} basis=${pnl.revenue_basis}`);
  check('P&L COGS equals the goods-issue ledger (2 × 1.000.000)',
    lock(pnl.cogs) === 2000000, `cogs=${pnl.cogs}`);
  check('Gross profit and margin are derived (2.000.000 / 50%)',
    lock(pnl.gross_profit) === 2000000 && Number(pnl.gross_margin_pct) === 50,
    `gross=${pnl.gross_profit} margin=${pnl.gross_margin_pct}`);

  // 2) The dashboard card must show exactly the same figures.
  const dash = (await call('GET', '/v2/managerial/executive-dashboard')).json || {};
  check('Executive dashboard agrees with /managerial/pnl',
    lock(dash.total_sales_revenue) === lock(pnl.gross_revenue)
      && Number(dash.gross_margin_pct) === Number(pnl.gross_margin_pct),
    `dash revenue=${dash.total_sales_revenue} margin=${dash.gross_margin_pct}`);
  check('Dashboard valuation and SKU count come from the product set',
    lock(dash.total_warehouse_valuation) > 0 && lock(dash.total_skus) >= 2,
    `valuation=${dash.total_warehouse_valuation} skus=${dash.total_skus}`);

  // 3) Causal check (QA F1): an SO that was never shipped must not move P&L.
  const pendingSo = await call('POST', '/v2/outbound/sales-orders', {
    client_name: 'MGR PENDING', items: [{ sku: fgSku, qty: 5, unit_price: 2000000 }]
  });
  const afterSo = (await call('GET', '/v2/managerial/pnl')).json || {};
  check('A CONFIRMED sales order does not change revenue or COGS',
    lock(afterSo.gross_revenue) === 4000000 && lock(afterSo.cogs) === 2000000,
    `revenue=${afterSo.gross_revenue} cogs=${afterSo.cogs}`);
  const pendingId = pendingSo.json?.so?.id || pendingSo.json?.id;
  if (pendingId) await call('DELETE', `/v2/outbound/sales-orders/${pendingId}`);

  // 4) Period filter (QA F4).
  const future = (await call('GET', `/v2/managerial/pnl?from=${day(1)}`)).json || {};
  check('Period filter in the future reports an empty period, margin n/a',
    lock(future.gross_revenue) === 0 && future.gross_margin_pct === null,
    `revenue=${future.gross_revenue} margin=${future.gross_margin_pct}`);
  const thisMonth = (await call('GET', `/v2/managerial/pnl?from=${day(0).slice(0, 8)}01&to=${day(0)}`)).json || {};
  check('Current-month filter keeps the delivered revenue',
    lock(thisMonth.gross_revenue) === 4000000 && /s\/d/.test(String(thisMonth.period || '')),
    `revenue=${thisMonth.gross_revenue} period=${thisMonth.period}`);

  // 4b) Range validation (QA Managerial retest N1): a reversed or impossible
  // range must be rejected instead of answering 200 with zeros.
  const reversed = `?from=${day(1)}&to=${day(-30)}`;
  for (const path of ['pnl', 'executive-dashboard', 'worker-performance']) {
    const bad = await call('GET', `/v2/managerial/${path}${reversed}`);
    check(`Reversed range on /managerial/${path} answers 400 INVALID_RANGE`,
      bad.status === 400 && bad.json?.code === 'INVALID_RANGE' && bad.json?.error === 'INVALID_RANGE',
      `HTTP ${bad.status} code=${bad.json?.code} head=${String(bad.text).slice(0, 40)}`);
  }
  const impossible = await call('GET', '/v2/managerial/pnl?from=2026-02-31&to=2026-03-05');
  check('Impossible calendar date (2026-02-31) answers 400 INVALID_RANGE',
    impossible.status === 400 && impossible.json?.code === 'INVALID_RANGE',
    `HTTP ${impossible.status} code=${impossible.json?.code}`);
  const goodRange = await call('GET', `/v2/managerial/pnl?from=${day(-30)}&to=${day(0)}`);
  check('A valid range still answers 200 (validation is not a blanket 400)',
    goodRange.status === 200 && String(goodRange.json?.period || '').includes('s/d'),
    `HTTP ${goodRange.status} period=${goodRange.json?.period}`);

  // 4c) Position vs period cards (QA N2) and the SO split (QA N3).
  const aging = (await call('GET', '/v2/inventory/aging')).json || {};
  check('Dashboard idle capital equals /inventory/aging (no hardcoded 0)',
    lock(dash.idle_capital) === lock(aging.idle_capital),
    `dashboard=${dash.idle_capital} aging=${aging.idle_capital}`);
  check('Dashboard declares valuation + idle capital as position metrics',
    Array.isArray(dash.position_metrics)
      && dash.position_metrics.includes('total_warehouse_valuation')
      && dash.position_metrics.includes('idle_capital'),
    `position_metrics=${JSON.stringify(dash.position_metrics)}`);
  check('SO split adds up (aktif = terkirim + belum terkirim)',
    lock(dash.active_sales_orders) === lock(dash.delivered_sales_orders) + lock(dash.open_sales_orders)
      && lock(dash.delivered_sales_orders) >= 1,
    `aktif=${dash.active_sales_orders} terkirim=${dash.delivered_sales_orders} belum=${dash.open_sales_orders}`);
  const openSo = await call('POST', '/v2/outbound/sales-orders', {
    client_name: 'MGR BELUM KIRIM', items: [{ sku: fgSku, qty: 1, unit_price: 2000000 }]
  });
  const dashOpen = (await call('GET', '/v2/managerial/executive-dashboard')).json || {};
  check('Unshipped SO stays in the "belum terkirim" bucket, not in revenue',
    lock(dashOpen.open_sales_orders) >= 1
      && lock(dashOpen.active_sales_orders) === lock(dash.active_sales_orders) + 1
      && lock(dashOpen.total_sales_revenue) === 4000000,
    `belum=${dashOpen.open_sales_orders} aktif=${dashOpen.active_sales_orders} revenue=${dashOpen.total_sales_revenue}`);
  const openSoId = openSo.json?.so?.id || openSo.json?.id;
  if (openSoId) await call('DELETE', `/v2/outbound/sales-orders/${openSoId}`);

  // 5) Worker performance: both tables must be populated from the same source.
  const wp = (await call('GET', '/v2/managerial/worker-performance')).json || {};
  const workers = wp.workers || [];
  const byDay = wp.by_day || [];
  check('Worker summary has at least one worker', workers.length >= 1, `${workers.length} workers`);
  check('Daily rows carry a date (the old UI filtered a key that never had one)',
    byDay.length >= 1 && byDay.every((row) => /^\d{4}-\d{2}-\d{2}$/.test(String(row.date || ''))),
    `${byDay.length} rows, sample=${byDay[0]?.date || '-'}`);
  check('Worker totals match the per-worker sums',
    Number(wp.totals?.tasks_done) === workers.reduce((a, w) => a + lock(w.tasks_done), 0)
      && Number(wp.totals?.workers) === workers.length,
    `totals=${wp.totals?.tasks_done} workers=${wp.totals?.workers}`);

  // 6) Empty tenant: zeros and null margin, never another tenant's numbers.
  const other = await call('POST', '/auth/register', {
    email: `qa.mgr2.${stamp.toLowerCase()}@moai.test`, password: `Qa!${stamp}`, company_name: `QA MGR2 ${stamp}`, name: 'QA MGR2'
  });
  const token2 = other.json?.session?.token || other.json?.token;
  const empty = (await call('GET', '/v2/managerial/pnl', undefined, token2)).json || {};
  check('A fresh tenant sees zero revenue and a null margin',
    lock(empty.gross_revenue) === 0 && empty.gross_margin_pct === null,
    `revenue=${empty.gross_revenue} margin=${empty.gross_margin_pct}`);

  finish();
};

function finish() {
  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((err) => { console.error('ERROR', err); process.exit(1); });
