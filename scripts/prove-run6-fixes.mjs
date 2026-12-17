#!/usr/bin/env node
// Proof for QA Run-6 findings:
//   H5 — a tenant cannot inject rows into another tenant's catalogue by
//        naming that tenant in `company_name` (session tenant always wins).
//   R1 — a write on one instance is visible on another immediately (the
//        hydrate TTL no longer hides cross-instance writes).
//
// Usage: node scripts/prove-run6-fixes.mjs <base>/api [secondaryBase]/api
// R1 needs a second server instance on the same DATABASE_URL; when the
// secondary base is omitted the R1 block is skipped (H5 still runs).

const BASE = process.env.API_URL || process.argv[2] || 'http://127.0.0.1:8090/api';
const SECONDARY = process.env.SECONDARY_API_URL || process.argv[3] || '';
const tag = Date.now();
let pass = 0;
let fail = 0;

function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('PASS ', name, detail); }
  else { fail += 1; console.log('FAIL ', name, detail); }
}

function client(base) {
  return async function call(path, method = 'GET', body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let json = null;
    const text = await res.text();
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, json, text };
  };
}
const call = client(BASE);

async function newTenant(label, c = call) {
  const email = `qa6.${label}.${tag}@moai.test`;
  const company = `QA6 ${label} ${tag}`;
  await c('/auth/register', 'POST', { email, password: 'QaProbe#2026', company_name: company, role: 'Admin' });
  const login = await c('/auth/login', 'POST', { email, password: 'QaProbe#2026' });
  const token = login.json?.session?.token || login.json?.token;
  if (!token) throw new Error('no token for ' + label);
  return { company, token, H: (p, m, b) => c(p, m, b, token) };
}

const rowsOf = (r) => (Array.isArray(r.json) ? r.json : (r.json?.items || []));

(async () => {
  const A = await newTenant('A');
  const B = await newTenant('B');

  // --- H5: body company_name must not move a row into another tenant --------
  const skuInject = `QA6-INJECT-${tag}`;
  let r = await B.H('/v2/master/products', 'POST', {
    sku: skuInject, name: 'Produk Injeksi', unit_price: 1, cost_price: 1, stock: 0,
    company_name: A.company
  });
  ok('H5 POST product with victim company_name -> 201', r.status === 201, `status=${r.status}`);
  ok('H5 product is owned by the caller tenant',
    String(r.json?.company_name || '').toUpperCase() === B.company.toUpperCase(),
    `company_name=${r.json?.company_name}`);

  let aList = await A.H('/v2/master/products');
  ok('H5 victim catalogue does NOT contain injected product',
    !rowsOf(aList).some(p => p.sku === skuInject),
    `victimRows=${rowsOf(aList).length}`);

  let bList = await B.H('/v2/master/products');
  ok('H5 injected product lives in the caller catalogue',
    rowsOf(bList).some(p => p.sku === skuInject),
    `callerRows=${rowsOf(bList).length}`);

  // PUT cannot re-assign a row to another tenant either.
  r = await B.H(`/v2/master/products/${encodeURIComponent(skuInject)}`, 'PUT', {
    name: 'Produk Injeksi 2', company_name: A.company
  });
  ok('H5 PUT product with victim company_name keeps caller tenant',
    r.status === 200 && String(r.json?.company_name || '').toUpperCase() === B.company.toUpperCase(),
    `status=${r.status} company_name=${r.json?.company_name}`);
  aList = await A.H('/v2/master/products');
  ok('H5 victim catalogue still clean after PUT', !rowsOf(aList).some(p => p.sku === skuInject));

  // Generic hierarchy create (warehouse) uses the same middleware.
  const whCode = `QA6W${String(tag).slice(-6)}`;
  r = await B.H('/v2/master/warehouses', 'POST', {
    name: `Gudang QA6 ${tag}`, code: whCode, company_name: A.company
  });
  ok('H5 POST warehouse with victim company_name -> owned by caller',
    r.status === 201 && String(r.json?.company_name || '').toUpperCase() === B.company.toUpperCase(),
    `status=${r.status} company_name=${r.json?.company_name}`);
  const aWh = await A.H('/v2/master/warehouses');
  ok('H5 victim warehouse list clean', !rowsOf(aWh).some(w => w.code === whCode));

  // --- R1: cross-instance freshness ---------------------------------------
  if (SECONDARY) {
    const S = client(SECONDARY);
    const C = await newTenant('C');
    // Warm instance #1 with the tenant's catalogue.
    let warm = await C.H('/v2/master/products');
    ok('R1 warm-up read on primary 200', warm.status === 200, `status=${warm.status}`);
    const skuFresh = `QA6-FRESH-${tag}`;
    const write = await C.H('/v2/master/products', 'POST', {
      sku: skuFresh, name: 'Produk Fresh Cross Instance', unit_price: 1000, cost_price: 500, stock: 0
    });
    ok('R1 write on secondary -> 201', write.status === 201, `status=${write.status}`);
    // Immediately read on the already-warm primary instance (no sleep, no retry).
    const read = await C.H('/v2/master/products');
    ok('R1 primary sees secondary write immediately',
      rowsOf(read).some(p => p.sku === skuFresh),
      `primaryRows=${rowsOf(read).length}`);

    // Stock moved on the secondary must be visible on the primary at once.
    const setup = await C.H('/v2/inventory/stock-setup', 'POST', {
      items: [{ sku: skuFresh, qty: 7 }], reason: 'QA6 R1 probe'
    });
    ok('R1 stock-setup on secondary 2xx', setup.status >= 200 && setup.status < 300, `status=${setup.status}`);
    const after = await C.H('/v2/master/products');
    const fresh = rowsOf(after).find(p => p.sku === skuFresh);
    ok('R1 primary sees secondary stock move immediately', Number(fresh?.stock) === 7, `stock=${fresh?.stock}`);
  } else {
    console.log('SKIP  R1 cross-instance block (no secondary base URL given)');
  }

  console.log(`\nProbe Run-6 fixes: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('Probe crashed:', err);
  process.exit(1);
});
