#!/usr/bin/env node
// Quick proof N3: Payment method validation
const BASE = process.env.API_URL || process.argv[2] || 'http://localhost:8090/api';

(async () => {
  // 1. Register & login
  const tag = Date.now().toString().slice(-6);
  const email = `n3quick${tag}@moai.test`;
  const company = `QA N3 QUICK ${tag}`;

  async function call(path, method = 'GET', body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const opts = { method, headers, body: body ? JSON.stringify(body) : undefined };
    const res = await fetch(BASE + path, opts);
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    return { status: res.status, json };
  }

  const reg = await call('/auth/register', 'POST', { email, password: 'Test123!', company_name: company, role: 'Admin' });
  const loginRes = await call('/auth/login', 'POST', { email, password: 'Test123!' });
  const token = loginRes.json?.session?.token || loginRes.json?.token;
  if (!token) {
    console.log('❌ No token obtained');
    process.exit(1);
  }
  const H = (p, m, b) => call(p, m, b, token);

  // 2. Create product + stock
  const sku = `N3-SKU-${tag}`;
  const prodRes = await H('/v2/master/products', 'POST', { sku, name: 'N3 Test Prod', unit_price: 10000, cost_price: 8000, stock: 5 });
  if (prodRes.status !== 201) {
    console.log('❌ Product create failed:', prodRes.json);
    process.exit(1);
  }

  // 3. Create SO -> SJ -> Ship -> Deliver (creates AR invoice)
  const so = await H('/v2/outbound/sales-orders', 'POST', {
    client_name: 'N3 Test Client',
    items: [{ sku, qty: 1, unit_price: 10000 }]
  });
  if (so.status !== 201) {
    console.log('❌ SO create failed:', so.json);
    process.exit(1);
  }

  const sj = await H('/v2/outbound/delivery-notes', 'POST', { so_number: so.json?.so_number });
  if (sj.status !== 201) {
    console.log('❌ SJ create failed:', sj.json);
    process.exit(1);
  }

  const sjId = sj.json?.delivery_note?.id;
  await H(`/v2/outbound/delivery-notes/${encodeURIComponent(sjId)}/ship`, 'POST', {});
  const del = await H(`/v2/outbound/delivery-notes/${encodeURIComponent(sjId)}/deliver`, 'POST', {});
  if (del.status !== 200 || !del.json?.invoice?.id) {
    console.log('❌ Deliver failed:', del.json);
    process.exit(1);
  }

  const invId = del.json.invoice.id;

  console.log('\n========================================');
  console.log('PROOF N3: Payment Method Validation');
  console.log('========================================\n');

  // Test 1: No method field
  let r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: 3000 });
  if (r.status === 400 && r.json?.code === 'PAY_BAD_METHOD') {
    console.log('✅ TEST 1: No method → 400 PAY_BAD_METHOD');
  } else {
    console.log('❌ TEST 1 FAILED: Expected 400 PAY_BAD_METHOD', r.status, r.json?.code);
    console.log(JSON.stringify(r.json, null, 2));
  }

  // Test 2: Invalid method
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: 3000, method: 'gopay' });
  if (r.status === 400 && r.json?.code === 'PAY_BAD_METHOD') {
    console.log('✅ TEST 2: Invalid method → 400 PAY_BAD_METHOD');
  } else {
    console.log('❌ TEST 2 FAILED: Expected 400 PAY_BAD_METHOD', r.status, r.json?.code);
    console.log(JSON.stringify(r.json, null, 2));
  }

  // Test 3: Valid method 'transfer'
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: 3000, method: 'transfer' });
  if (r.status === 200 && r.json?.payment?.method === 'transfer') {
    console.log('✅ TEST 3: Valid method=transfer → 200 success');
  } else {
    console.log('❌ TEST 3 FAILED: Expected 200 with method=transfer', r.status);
    console.log(JSON.stringify(r.json, null, 2));
  }

  // Test 4: Valid method 'cash' (uppercase accepted)
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: 5000, method: 'CASH' });
  if (r.status === 200 && r.json?.payment?.method === 'cash') {
    console.log('✅ TEST 4: Valid method=CASH (case-insensitive) → 200 success');
  } else {
    console.log('❌ TEST 4 FAILED: Expected 200 with method=cash', r.status);
    console.log(JSON.stringify(r.json, null, 2));
  }

  // Test 5: AP bill - no method
  // Create PO -> GRN -> QC -> AP bill
  const po = await H('/v2/scm/purchase-orders', 'POST', { supplier_name: 'N3 Vendor', items: [{ sku, qty: 2, unit_price: 8000 }] });
  const grn = await H('/v2/scm/goods-receipts', 'POST', { po_number: po.json?.po_number, items: [{ sku, qty: 2 }] });
  await H(`/v2/scm/qc-inspections/${encodeURIComponent(grn.json?.gr_number)}/action`, 'POST', { action: 'PASS' });

  // Get AP bill
  const billsRes = await H('/v2/finance/ap-bills');
  const bills = Array.isArray(billsRes.json) ? billsRes.json : (billsRes.json?.items || []);
  const bill = bills.find(b => b.po_number === po.json?.po_number);
  if (!bill) {
    console.log('❌ Could not find AP bill');
    console.log(JSON.stringify(billsRes.json, null, 2));
  } else {
    r = await H(`/v2/finance/ap-bills/${encodeURIComponent(bill.id)}/pay`, 'POST', { amount: 5000 });
    if (r.status === 400 && r.json?.code === 'PAY_BAD_METHOD') {
      console.log('✅ TEST 5: AP pay without method → 400 PAY_BAD_METHOD');
    } else {
      console.log('❌ TEST 5 FAILED: Expected 400 PAY_BAD_METHOD', r.status, r.json?.code);
      console.log(JSON.stringify(r.json, null, 2));
    }

    // Test 6: AP with valid method
    r = await H(`/v2/finance/ap-bills/${encodeURIComponent(bill.id)}/pay`, 'POST', { amount: 5000, method: 'giro' });
    if (r.status === 200 && r.json?.payment?.method === 'giro') {
      console.log('✅ TEST 6: AP pay with method=giro → 200 success');
    } else {
      console.log('❌ TEST 6 FAILED: Expected 200 with method=giro', r.status);
      console.log(JSON.stringify(r.json, null, 2));
    }
  }

  console.log('\n========================================');
  console.log('Proof N3 Complete');
  console.log('========================================\n');
})();
