const BASE = process.env.API_URL || process.argv[2] || 'http://localhost:5000/api';
const tag = Date.now();
let pass = 0, fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass += 1; console.log('PASS ', name, detail); }
  else { fail += 1; console.log('FAIL ', name, detail); }
}
async function call(path, method = 'GET', body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}
(async () => {
  const email = `qa3.probe.${tag}@moai.test`;
  const company = `QA3 PROBE ${tag}`;
  await call('/auth/register', 'POST', { email, password: 'QaProbe#2026', company_name: company, role: 'Admin' });
  const login = await call('/auth/login', 'POST', { email, password: 'QaProbe#2026' });
  const token = login.json?.session?.token || login.json?.token;
  ok('login', Boolean(token), `status=${login.status}`);
  const H = (p, m, b) => call(p, m, b, token);

  // H4 duplicate / missing SKU
  let r = await H('/v2/master/products', 'POST', { name: 'No SKU', stock: 1 });
  ok('product missing sku -> 400', r.status === 400 && r.json?.code === 'SKU_REQUIRED', `status=${r.status} code=${r.json?.code}`);
  const sku = `QA3-P-${tag}`;
  r = await H('/v2/master/products', 'POST', { sku, name: 'Produk QA3', unit_price: 10000, cost_price: 5000, stock: 10 });
  ok('product create 201', r.status === 201, `status=${r.status}`);
  r = await H('/v2/master/products', 'POST', { sku, name: 'Duplikat', stock: 0 });
  ok('duplicate sku -> 409', r.status === 409 && r.json?.code === 'SKU_DUPLICATE', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/master/products', 'PUT', [
    { sku: `QA3-DUP-${tag}`, name: 'A', stock: 0 },
    { sku: `QA3-DUP-${tag}`, name: 'B', stock: 0 }
  ]);
  ok('bulk import duplicate sku -> 409', r.status === 409 && r.json?.code === 'SKU_DUPLICATE', `status=${r.status} code=${r.json?.code}`);

  // H2 adjustments + ledger invariant
  const ledgerSum = async () => {
    const m = await H('/v2/inventory/movements');
    const list = Array.isArray(m.json) ? m.json : (m.json?.items || []);
    return list.filter((x) => x.sku === sku).reduce((s, x) => s + (Number(x.qty) || 0), 0);
  };
  const stockOf = async () => {
    const p = await H('/v2/master/products');
    const list = Array.isArray(p.json) ? p.json : (p.json?.items || []);
    return Number(list.find((x) => x.sku === sku)?.stock || 0);
  };
  ok('opening stock matches ledger', await stockOf() === 10 && await ledgerSum() === 10, `stock=${await stockOf()} ledger=${await ledgerSum()}`);
  r = await H('/v2/inventory/adjustments', 'POST', { product_sku: sku, qty: 3, reason: 'Test +3' });
  ok('adjustment +3 -> 201', r.status === 201 && r.json?.movement?.product_sku === sku, `status=${r.status}`);
  r = await H('/v2/inventory/adjustments', 'POST', { product_sku: sku, qty: -1, reason: 'Test -1' });
  ok('adjustment -1 -> 201', r.status === 201, `status=${r.status}`);
  r = await H('/v2/inventory/adjustments', 'POST', { product_sku: sku, qty: -999, reason: 'Oversell' });
  ok('oversell adjustment rejected -> 409', r.status === 409 || r.status === 400, `status=${r.status} code=${r.json?.code}`);
  ok('stock 12 after reject', await stockOf() === 12, `stock=${await stockOf()}`);
  ok('ledger sum equals stock 12', await ledgerSum() === 12, `ledger=${await ledgerSum()}`);
  r = await H('/v2/inventory/adjustments', 'POST', { qty: 2, reason: 'No SKU' });
  ok('adjustment without sku -> 400', r.status === 400 && r.json?.code === 'ADJ_NO_SKU', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/inventory/adjustments', 'POST', { product_sku: sku, qty: 0, reason: 'Zero' });
  ok('adjustment qty 0 -> 400', r.status === 400 && r.json?.code === 'ADJ_BAD_QTY', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/inventory/adjustments', 'POST', { product_sku: `NOPE-${tag}`, qty: 1, reason: 'Unknown' });
  ok('adjustment unknown sku -> 404', r.status === 404 && r.json?.code === 'ADJ_SKU_NOT_FOUND', `status=${r.status} code=${r.json?.code}`);

  // M3 BOM validation / duplicate / preserve labor
  const comp = `QA3-C-${tag}`;
  await H('/v2/master/products', 'POST', { sku: comp, name: 'Komponen QA3', stock: 0, cost_price: 2000 });
  r = await H('/v2/assembly/boms', 'POST', { target_sku: sku, target_name: 'Produk QA3', components: [], labor_cost: 5000, overhead_cost: 1000 });
  ok('BOM without components -> 400', r.status === 400 && r.json?.code === 'BOM_NO_COMPONENTS', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/assembly/boms', 'POST', { target_sku: sku, target_name: 'Produk QA3', components: [{ sku: `NOPE-${tag}`, qty: 1 }], labor_cost: 5000, overhead_cost: 1000 });
  ok('BOM unknown component -> 400', r.status === 400 && r.json?.code === 'BOM_COMPONENT_NOT_FOUND', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/assembly/boms', 'POST', { target_sku: sku, target_name: 'Produk QA3', components: [{ sku: comp, qty: 1 }], labor_cost: 5000, overhead_cost: 1000 });
  ok('BOM create 201', r.status === 201, `status=${r.status}`);
  const bomId = r.json?.id;
  r = await H('/v2/assembly/boms', 'POST', { target_sku: sku, target_name: 'Produk QA3', components: [{ sku: comp, qty: 2 }], labor_cost: 9999 });
  ok('second BOM same target -> 409', r.status === 409 && r.json?.code === 'BOM_DUPLICATE_TARGET', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/assembly/boms', 'POST', { id: bomId, target_sku: sku, target_name: 'Produk QA3', components: [{ sku: comp, qty: 2 }] });
  ok('BOM update keeps labor 5000 + overhead 1000', r.status === 201 && Number(r.json?.labor_cost) === 5000 && Number(r.json?.overhead_cost) === 1000, `status=${r.status} labor=${r.json?.labor_cost} overhead=${r.json?.overhead_cost}`);

  // M2 PO status
  r = await H('/v2/scm/purchase-orders', 'POST', { po_number: `PO-QA3-${tag}`, supplier_name: 'Vendor QA', status: 'APPROVED', items: [{ sku, qty: 2, unit_price: 5000 }] });
  ok('PO create 201', r.status === 201, `status=${r.status}`);
  const poId = r.json?.id || `PO-QA3-${tag}`;
  r = await H(`/v2/scm/purchase-orders/${encodeURIComponent(poId)}/status`, 'PATCH', { status: 'DRAFT' });
  ok('PO APPROVED -> DRAFT rejected 409', r.status === 409 && r.json?.code === 'PO_STATUS_BACKWARD', `status=${r.status} code=${r.json?.code}`);
  r = await H(`/v2/scm/purchase-orders/${encodeURIComponent(poId)}/status`, 'PATCH', { status: 'SENT' });
  ok('PO APPROVED -> SENT allowed', r.status === 200 && r.json?.status === 'SENT', `status=${r.status} po=${r.json?.status}`);

  // M4 requisition
  r = await H('/v2/scm/requisitions', 'POST', {});
  ok('PR without items -> 400', r.status === 400 && r.json?.code === 'PR_NO_ITEMS', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/scm/requisitions', 'POST', { items: [{ sku, qty: 0 }] });
  ok('PR bad qty -> 400', r.status === 400 && r.json?.code === 'PR_LINE_BAD_QTY', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/scm/requisitions', 'POST', { items: [{ sku, qty: 2 }] });
  ok('PR with items -> 201', r.status === 201, `status=${r.status}`);

  // H1/M5 AR partial + payment record via SO -> SJ -> deliver
  let so = await H('/v2/outbound/sales-orders', 'POST', { client_name: 'Klien QA3', items: [{ sku, qty: 1, unit_price: 10000 }] });
  ok('SO create 201', so.status === 201, `status=${so.status}`);
  let sj = await H('/v2/outbound/delivery-notes', 'POST', { so_number: so.json?.so_number });
  ok('SJ create 201', sj.status === 201, `status=${sj.status}`);
  const sjId = sj.json?.delivery_note?.id;
  let sh = await H(`/v2/outbound/delivery-notes/${encodeURIComponent(sjId)}/ship`, 'POST', {});
  ok('SJ ship 200', sh.status === 200, `status=${sh.status}`);
  r = await H(`/v2/outbound/delivery-notes/${encodeURIComponent(sjId)}/deliver`, 'POST', {});
  ok('SJ deliver 200', r.status === 200, `status=${r.status}`);
  const inv = r.json?.invoice || {};
  const invId = inv.id;
  const invNo = inv.inv_no;
  const invTotal = Number(inv.total ?? inv.amount);
  ok('AR invoice created with total', Boolean(invId) && invTotal > 0, `id=${invId} total=${invTotal}`);
  const half = Math.round(invTotal / 2);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: -1000, method: 'transfer' });
  ok('AR negative pay -> 400', r.status === 400 && r.json?.code === 'PAY_BAD_AMOUNT', `status=${r.status} code=${r.json?.code}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: half, method: 'transfer' });
  ok('AR partial pay -> partial', r.status === 200 && r.json?.invoice?.status === 'partial' && Number(r.json?.balance) === invTotal - half, `status=${r.status} inv=${r.json?.invoice?.status} bal=${r.json?.balance} due=${invTotal - half}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: invTotal, method: 'transfer' });
  ok('AR overpay rejected 409', r.status === 409 && r.json?.code === 'PAY_OVERPAY', `status=${r.status} code=${r.json?.code}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: invTotal - half, method: 'transfer' });
  ok('AR final pay -> paid', r.status === 200 && r.json?.invoice?.status === 'paid' && Number(r.json?.balance) === 0, `status=${r.status} inv=${r.json?.invoice?.status} bal=${r.json?.balance}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(invId)}/pay`, 'POST', { amount: 1, method: 'transfer' });
  ok('AR pay again -> 409', r.status === 409 && r.json?.code === 'AR_ALREADY_PAID', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/finance/ar-invoices');
  const invList = Array.isArray(r.json) ? r.json : (r.json?.items || r.json?.invoices || []);
  const invRow = invList.find((x) => x.id === invId || x.inv_no === invNo);
  ok('AR invoice list keeps balance 0', invRow && Number(invRow.balance) === 0, `balance=${invRow?.balance}`);

  // AP partial via PO -> GRN -> QC PASS, then payment records
  const poBill = await H('/v2/scm/purchase-orders', 'POST', { supplier_name: 'Vendor AP QA3', items: [{ sku, qty: 4, unit_price: 5000 }] });
  ok('AP chain PO create 201', poBill.status === 201, `status=${poBill.status}`);
  const grn = await H('/v2/scm/goods-receipts', 'POST', { po_number: poBill.json?.po_number, items: [{ sku, qty: 4 }] });
  ok('GRN create 201', grn.status === 201, `status=${grn.status}`);
  const qc = await H(`/v2/scm/qc-inspections/${encodeURIComponent(grn.json?.gr_number)}/action`, 'POST', { action: 'PASS' });
  ok('QC PASS releases AP bill', qc.status === 200 && Boolean(qc.json?.ap_bill || qc.json?.bill), `status=${qc.status}`);
  r = await H('/v2/finance/ap-bills');
  const bills = Array.isArray(r.json) ? r.json : (r.json?.items || []);
  const bill = bills.find((x) => x.po_number === poBill.json?.po_number);
  ok('AP bill found for PO', Boolean(bill), `bill=${bill?.id} amount=${bill?.amount}`);
  const billId = bill?.id;
  const billTotal = Number(bill?.amount || 0);
  ok('AP bill amount > 0', billTotal > 0, `amount=${billTotal}`);
  const bhalf = Math.round(billTotal / 2);
  r = await H(`/v2/finance/ap-bills/${encodeURIComponent(billId)}/pay`, 'POST', { amount: bhalf, method: 'transfer' });
  ok('AP partial pay -> partial', r.status === 200 && r.json?.bill?.status === 'partial' && Number(r.json?.balance) === billTotal - bhalf, `status=${r.status} bill=${r.json?.bill?.status} bal=${r.json?.balance} due=${billTotal - bhalf}`);
  r = await H(`/v2/finance/ap-bills/${encodeURIComponent(billId)}/pay`, 'POST', { amount: billTotal - bhalf, method: 'transfer' });
  ok('AP final pay -> paid', r.status === 200 && r.json?.bill?.status === 'paid' && Number(r.json?.balance) === 0, `status=${r.status} bill=${r.json?.bill?.status} bal=${r.json?.balance}`);
  r = await H(`/v2/finance/ap-bills/${encodeURIComponent(billId)}/pay`, 'POST', { amount: 1, method: 'transfer' });
  ok('AP pay again -> 409', r.status === 409 && r.json?.code === 'AP_ALREADY_PAID', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/finance/payments');
  const pays = Array.isArray(r.json) ? r.json : (r.json?.items || []);
  const apPays = pays.filter((x) => x.type === 'AP' && (x.ref_bill_id === billId || x.ref_id === billId));
  const arPays = pays.filter((x) => x.type === 'AR' && (x.ref_id === invId || x.ref_inv_no === invNo));
  ok('AP payments recorded 2', apPays.length === 2 && apPays.reduce((s, x) => s + Number(x.amount || 0), 0) === billTotal, `count=${apPays.length} sum=${apPays.reduce((s, x) => s + Number(x.amount || 0), 0)}`);
  ok('AR payments recorded 2', arPays.length === 2 && arPays.reduce((s, x) => s + Number(x.amount || 0), 0) === invTotal, `count=${arPays.length} sum=${arPays.reduce((s, x) => s + Number(x.amount || 0), 0)}`);
  ok('payment records carry company_name', [...apPays, ...arPays].every((x) => x.company_name === company), `companies=${[...new Set([...apPays, ...arPays].map((x) => x.company_name))].join(',')}`);

  console.log(`\nProbe QA3: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
