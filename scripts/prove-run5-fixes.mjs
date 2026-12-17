#!/usr/bin/env node
// Proof for QA Run-5 findings: C2 (tenant scope on bulk PUT), R2 (stock via PUT),
// N2 (serial for opening stock).
// Usage: node scripts/prove-run5-fixes.mjs <base>/api

const BASE = process.env.API_URL || process.argv[2] || 'http://127.0.0.1:8090/api';
const tag = Date.now();
let pass = 0;
let fail = 0;

function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('PASS ', name, detail); }
  else { fail += 1; console.log('FAIL ', name, detail); }
}

async function call(path, method = 'GET', body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

async function newTenant(label) {
  const email = `qa5.${label}.${tag}@moai.test`;
  const company = `QA5 ${label} ${tag}`;
  await call('/auth/register', 'POST', { email, password: 'QaProbe#2026', company_name: company, role: 'Admin' });
  const login = await call('/auth/login', 'POST', { email, password: 'QaProbe#2026' });
  const token = login.json?.session?.token || login.json?.token;
  if (!token) throw new Error('no token for ' + label);
  return { company, token, H: (p, m, b) => call(p, m, b, token) };
}

(async () => {
  const A = await newTenant('A');
  const B = await newTenant('B');

  const skuA = `QA5-A-${tag}`;
  let r = await A.H('/v2/master/products', 'POST', {
    sku: skuA, name: 'Produk Tenant A', unit_price: 10000, cost_price: 5000, stock: 2
  });
  ok('C2 setup: tenant A product 201', r.status === 201, `status=${r.status}`);
  const prodAId = r.json?.id;

  const skuB = `QA5-B-${tag}`;
  r = await B.H('/v2/master/products', 'POST', {
    sku: skuB, name: 'Produk Tenant B', unit_price: 20000, cost_price: 9000, stock: 1
  });
  ok('C2 setup: tenant B product 201', r.status === 201, `status=${r.status}`);

  // --- C2: bulk PUT from B must not wipe tenant A ------------------------
  const skuB2 = `QA5-B2-${tag}`;
  r = await B.H('/v2/master/products', 'PUT', [
    { sku: skuB, name: 'Produk Tenant B', unit_price: 20000, cost_price: 9000, stock: 1 },
    { sku: skuB2, name: 'Produk Baru B', unit_price: 15000, cost_price: 7000, stock: 0 }
  ]);
  ok('C2 bulk PUT own tenant 200', r.status === 200 && r.json?.replaced === true, `status=${r.status} count=${r.json?.count}`);

  let listA = await A.H('/v2/master/products');
  const aRows = Array.isArray(listA.json) ? listA.json : (listA.json?.items || []);
  ok('C2 tenant A catalogue survives B bulk PUT', aRows.some(p => p.sku === skuA) && !aRows.some(p => p.sku === skuB2),
    `rows=${aRows.map(p => p.sku).join(',')}`);

  // B cannot write a row claiming tenant A's company_name
  r = await B.H('/v2/master/products', 'PUT', [
    { sku: `QA5-X-${tag}`, name: 'Hijack', company_name: A.company, unit_price: 1, cost_price: 1, stock: 0 }
  ]);
  ok('C2 cross-tenant row rejected 403', r.status === 403 && r.json?.code === 'TENANT_FORBIDDEN', `status=${r.status} code=${r.json?.code}`);

  listA = await A.H('/v2/master/products');
  const aRows2 = Array.isArray(listA.json) ? listA.json : (listA.json?.items || []);
  ok('C2 tenant A intact after rejected cross-tenant PUT', aRows2.some(p => p.sku === skuA), `rows=${aRows2.map(p => p.sku).join(',')}`);

  // --- R2: stock cannot change silently through master PUT ---------------
  r = await B.H(`/v2/master/products/${encodeURIComponent(skuB)}`, 'PUT', { stock: 99 });
  ok('R2 single PUT stock change -> 409 STOCK_VIA_MUTATION_ONLY',
    r.status === 409 && r.json?.code === 'STOCK_VIA_MUTATION_ONLY', `status=${r.status} code=${r.json?.code}`);

  r = await B.H(`/v2/master/products/${encodeURIComponent(skuB)}`, 'PUT', { stock: 1, name: 'Produk Tenant B' });
  ok('R2 single PUT same stock -> 200', r.status === 200, `status=${r.status}`);

  r = await B.H('/v2/master/products', 'PUT', [
    { sku: skuB, name: 'Produk Tenant B', unit_price: 20000, cost_price: 9000, stock: 7 }
  ]);
  ok('R2 bulk PUT stock change -> 409 STOCK_VIA_MUTATION_ONLY',
    r.status === 409 && r.json?.code === 'STOCK_VIA_MUTATION_ONLY', `status=${r.status} code=${r.json?.code}`);

  // New SKU with opening stock via bulk PUT gets an ADJ_IN movement
  const skuB3 = `QA5-B3-${tag}`;
  r = await B.H('/v2/master/products', 'PUT', [
    { sku: skuB, name: 'Produk Tenant B', unit_price: 20000, cost_price: 9000, stock: 1 },
    { sku: skuB3, name: 'Produk Opening B3', unit_price: 5000, cost_price: 2500, stock: 3 }
  ]);
  ok('R2 bulk PUT new SKU with opening stock 200', r.status === 200, `status=${r.status}`);
  const movs = await B.H('/v2/inventory/movements');
  const movList = Array.isArray(movs.json) ? movs.json : (movs.json?.items || []);
  const b3Sum = movList.filter(m => (m.sku || m.product_sku) === skuB3).reduce((s, m) => s + (Number(m.qty) || 0), 0);
  ok('R2 new SKU opening stock has ledger movement', b3Sum === 3, `ledger=${b3Sum}`);

  // --- N2: serial for opening stock --------------------------------------
  const skuS = `QA5-SN-${tag}`;
  r = await B.H('/v2/master/products', 'POST', {
    sku: skuS, name: 'Produk Serial Opening', unit_price: 5000, cost_price: 2500, stock: 2, is_serial: true
  });
  ok('N2 setup: serial product 201', r.status === 201, `status=${r.status}`);

  const sn = `SN-QA5-${tag}-001`;
  r = await B.H('/v2/inventory/serials', 'POST', { sku: skuS, serial_no: sn, ref_doc: 'OPENING-2026-12' });
  ok('N2 serial with opening ref -> 201', r.status === 201, `status=${r.status} code=${r.json?.code}`);

  r = await B.H('/v2/inventory/serials', 'POST', { sku: skuS, serial_no: sn, ref_doc: 'OPENING-2026-12' });
  ok('N2 duplicate serial -> 409 SN_DUPLICATE', r.status === 409 && r.json?.code === 'SN_DUPLICATE', `status=${r.status} code=${r.json?.code}`);

  r = await B.H('/v2/inventory/serials', 'POST', { sku: skuS, serial_no: `SN-QA5-${tag}-002`, ref_doc: 'BOGUS-123' });
  ok('N2 unknown non-opening ref -> 404 SN_BAD_REF', r.status === 404 && r.json?.code === 'SN_BAD_REF', `status=${r.status} code=${r.json?.code}`);

  console.log(`\nProbe Run-5 fixes: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('Probe crashed:', err);
  process.exit(1);
});
