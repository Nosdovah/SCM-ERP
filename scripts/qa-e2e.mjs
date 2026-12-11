// End-to-end proof of the QA-simulasi fixes against a live deployment.
// Usage: node qa_e2e.mjs https://host/api
const BASE = process.argv[2];
if (!BASE) { console.error('usage: node qa_e2e.mjs <base-api-url>'); process.exit(1); }

let token = null;
const call = async (path, { method = 'GET', body, auth = true } = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth && token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
};

const list = (v) => (Array.isArray(v) ? v : (v?.items || v?.quotes || v?.data || v?.rows || []));

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const stamp = Date.now();
const email = `qa.e2e.${stamp}@moai.test`;
const company = `QA E2E ${stamp}`;

// 1. tenant + session
let r = await call('/auth/register', { method: 'POST', auth: false, body: { email, password: 'QaE2E#2026', company_name: company, role: 'Admin' } });
check('register tenant', r.status === 201 || r.status === 200, `HTTP ${r.status}`);
r = await call('/auth/login', { method: 'POST', auth: false, body: { email, password: 'QaE2E#2026' } });
token = r.json?.session?.token || r.json?.token;
check('login', Boolean(token && token.startsWith('moai_sess_')), `HTTP ${r.status}`);

// 2. master data
const prod = async (sku, name, cost, price, stock, rp) => (await call('/v2/master/products', {
  method: 'POST', body: { sku, name, uom: 'UNIT', category: 'COMPONENT', item_type: 'COMPONENT', cost_price: cost, unit_price: price, stock, reorder_point: rp, reorder_qty: rp * 2 },
})).json;
const cpu = await prod('E2E-CPU-01', 'E2E CPU', 2500000, 3000000, 30, 5);
const ram = await prod('E2E-RAM-01', 'E2E RAM', 750000, 900000, 80, 25);
const listed = (await call('/v2/master/products')).json;
const cpuRow = listed.find((p) => p.sku === 'E2E-CPU-01');
const ramRow = listed.find((p) => p.sku === 'E2E-RAM-01');
check('products carry per-SKU reorder_point', Boolean(cpuRow && ramRow) && cpuRow.reorder_point === 5 && ramRow.reorder_point === 25, `cpu rp=${cpuRow?.reorder_point} ram rp=${ramRow?.reorder_point}`);

// 3. PO (total computed by the server)
r = await call('/v2/scm/purchase-orders', {
  method: 'POST',
  body: { supplier_name: 'E2E SUPPLIER', items: [{ sku: 'E2E-CPU-01', qty: 2, unit_price: 2500000 }, { sku: 'E2E-RAM-01', qty: 4, unit_price: 750000 }] },
});
const po = r.json;
check('PO has server-computed total', Number(po?.total) === 8000000, `total=${po?.total}`);

// 4. invalid documents are refused
r = await call('/v2/scm/purchase-orders', { method: 'POST', body: {} });
check('empty PO refused (400)', r.status === 400, `HTTP ${r.status} ${r.json?.code || ''}`);
r = await call('/v2/scm/goods-receipts', { method: 'POST', body: { po_number: po.po_number, items: [{ sku: 'E2E-CPU-01', qty: 0 }] } });
check('GRN with qty 0 refused (400)', r.status === 400, `HTTP ${r.status} ${r.json?.code || ''}`);

// 5. GRN → QC inspection → release
// F1: a confirmed SO must not be revenue until it ships.
const pnlBeforeShip = (await call('/v2/managerial/pnl')).json;
r = await call('/v2/scm/goods-receipts', { method: 'POST', body: { po_number: po.po_number, items: [{ sku: 'E2E-CPU-01', qty: 2 }, { sku: 'E2E-RAM-01', qty: 4 }] } });
const grn = r.json;
check('GRN stores total + opens inspection', Number(grn?.total) === 8000000 && Boolean(grn?.qc_inspection?.id), `total=${grn?.total} qc=${grn?.qc_inspection?.qc_number}`);

r = await call(`/v2/scm/goods-receipts/${grn.id}`, { method: 'PUT', body: { status: 'QC_RELEASED' } });
check('PUT status QC_RELEASED blocked (400)', r.status === 400, `HTTP ${r.status} ${r.json?.code || ''}`);

const stockBefore = (await call('/v2/master/products')).json.find((p) => p.sku === 'E2E-CPU-01').stock;
r = await call(`/v2/scm/qc-inspections/${grn.gr_number}/action`, { method: 'POST', body: { action: 'PASS', pass_qty: 2, reject_qty: 0, note: 'E2E partial' } });
const release = r.json;
const stockAfter = (await call('/v2/master/products')).json.find((p) => p.sku === 'E2E-CPU-01').stock;
check('QC release moves stock', stockAfter === stockBefore + 2, `${stockBefore} -> ${stockAfter}`);
const inspRow = ((await call('/v2/scm/qc-inspections')).json || []).find((q) => q.gr_number === grn.gr_number);
check('inspection records pass/reject quantities', Number(inspRow?.pass_qty) === 2 && Boolean(inspRow?.inspected_at), `pass_qty=${inspRow?.pass_qty} inspected_at=${inspRow?.inspected_at ? 'set' : 'null'}`);
check('QC release creates AP bill matching the PO', Number(release?.ap_bill?.amount) === 8000000 && release?.ap_bill?.po_number === po.po_number, `bill=${release?.ap_bill?.amount} po=${release?.ap_bill?.po_number}`);

r = await call(`/v2/scm/qc-inspections/${grn.gr_number}/action`, { method: 'POST', body: { action: 'PASS' } });
check('double release refused (409)', r.status === 409, `HTTP ${r.status} ${r.json?.code || ''}`);

// 6. BOM → assembly (qty honoured, FG + serial produced, components consumed)
await call('/v2/assembly/boms', { method: 'POST', body: { target_sku: 'E2E-PC-01', name: 'E2E Build', labor_cost: 150000, overhead_cost: 100000, components: [{ component_sku: 'E2E-CPU-01', qty: 1, scrap_pct: 1 }, { component_sku: 'E2E-RAM-01', qty: 2, scrap_pct: 0.5 }] } });
r = await call('/v2/assembly/orders', { method: 'POST', body: { target_sku: 'E2E-PC-01', qty: 999999 } });
check('build without components refused (409)', r.status === 409, `HTTP ${r.status} ${r.json?.code || ''}`);
r = await call('/v2/assembly/orders', { method: 'POST', body: { target_sku: 'E2E-PC-01', qty: 2 } });
const asm = r.json;
check('assembly honours qty', Number(asm?.qty_to_build) === 2, `qty_to_build=${asm?.qty_to_build}`);
const cpuBeforeAsm = (await call('/v2/master/products')).json.find((p) => p.sku === 'E2E-CPU-01').stock;
r = await call(`/v2/assembly/orders/${asm.id}/complete`, { method: 'PATCH' });
const fg = (await call('/v2/master/products')).json.find((p) => p.sku === 'E2E-PC-01');
const cpuAfterAsm = (await call('/v2/master/products')).json.find((p) => p.sku === 'E2E-CPU-01').stock;
const serials = (await call('/v2/inventory/serials')).json;
const fgSerials = (Array.isArray(serials) ? serials : []).filter((s) => s.sku === 'E2E-PC-01');
check('assembly consumes components + produces FG with serials', fg?.stock === 2 && cpuAfterAsm === cpuBeforeAsm - 2 && fgSerials.length === 2, `fg=${fg?.stock} cpu ${cpuBeforeAsm}->${cpuAfterAsm} sn=${fgSerials.length}`);

// 7. SO → SJ → AR
r = await call('/v2/outbound/sales-orders', { method: 'POST', body: { client_name: 'E2E CLIENT', items: [{ sku: 'E2E-PC-01', qty: 1, unit_price: 6000000 }] } });
const so = r.json;
check('SO has server-computed total', Number(so?.total) === 6000000, `total=${so?.total}`);
const pnlPreSj = (await call('/v2/managerial/pnl')).json;
check('unshipped SO is not revenue', Number(pnlPreSj.gross_revenue) === Number(pnlBeforeShip.gross_revenue), `before=${pnlBeforeShip.gross_revenue} after-SO=${pnlPreSj.gross_revenue} unbilled=${pnlPreSj.unbilled_revenue}`);
r = await call('/v2/outbound/delivery-notes', { method: 'POST', body: { so_number: 'SO-TIDAK-ADA' } });
check('SJ for unknown SO refused (404)', r.status === 404, `HTTP ${r.status} ${r.json?.code || ''}`);
r = await call('/v2/outbound/delivery-notes', { method: 'POST', body: { so_number: so.so_number } });
const sj = r.json?.delivery_note;
const inv = r.json?.invoice;
const fgAfterSj = (await call('/v2/master/products')).json.find((p) => p.sku === 'E2E-PC-01');
check('SJ derives client + value from the SO', sj?.client_name === 'E2E CLIENT' && Number(sj?.total) === 6000000, `client=${sj?.client_name} total=${sj?.total}`);
check('AR invoice is a separate document with the SJ value', Boolean(inv?.id && inv.id !== sj?.id) && Number(inv?.amount) === 6000000, `inv=${inv?.inv_no} amount=${inv?.amount}`);
check('delivery issues a GI (stock down)', fgAfterSj?.stock === 1, `fg=${fgAfterSj?.stock}`);
const pnlPostSj = (await call('/v2/managerial/pnl')).json;
check('revenue is recognised on shipment with real COGS', pnlPostSj.revenue_basis === 'delivery_notes'
  && Number(pnlPostSj.gross_revenue) >= 6000000
  && Number(pnlPostSj.cogs) > 0
  && Number(pnlPostSj.gross_margin_pct) < 100,
  `basis=${pnlPostSj.revenue_basis} rev=${pnlPostSj.gross_revenue} cogs=${pnlPostSj.cogs} margin=${pnlPostSj.gross_margin_pct}%`);
const snAfter = (await call('/v2/inventory/serials')).json;
const snFg = (Array.isArray(snAfter) ? snAfter : []).filter((s) => s.sku === 'E2E-PC-01');
const snInStock = snFg.filter((s) => String(s.status).toUpperCase() === 'IN_STOCK');
check('serial traceability follows the shipment', snFg.length === 2 && snInStock.length === 1, `total SN=${snFg.length} in-stock=${snInStock.length}`);

// 8. ledger direction
const before = (await call('/v2/master/products')).json.find((p) => p.sku === 'E2E-RAM-01').stock;
r = await call('/v2/inventory/movements', { method: 'POST', body: { sku: 'E2E-RAM-01', movement_type: 'OUT', qty: 5 } });
const after = (await call('/v2/master/products')).json.find((p) => p.sku === 'E2E-RAM-01').stock;
check('OUT movement subtracts stock', Number(r.json?.qty) === -5 && after === before - 5, `${before} -> ${after}, ledger qty=${r.json?.qty}`);
r = await call('/v2/inventory/movements', { method: 'POST', body: { sku: 'E2E-RAM-01', movement_type: 'OUT', qty: 0 } });
check('movement qty 0 refused (400)', r.status === 400, `HTTP ${r.status}`);

// 9. VOID excluded from KPI lists
r = await call('/v2/scm/purchase-orders', { method: 'POST', body: { supplier_name: 'E2E VOID', items: [{ sku: 'E2E-RAM-01', qty: 1, unit_price: 750000 }] } });
const voidPo = r.json;
await call(`/v2/scm/purchase-orders/${voidPo.id}`, { method: 'DELETE' });
const livePo = (await call('/v2/scm/purchase-orders')).json;
const allPo = (await call('/v2/scm/purchase-orders?include_void=true')).json;
check('VOID PO hidden from KPI list, visible with include_void', !livePo.some((x) => x.id === voidPo.id) && allPo.some((x) => x.id === voidPo.id), `live=${livePo.length} all=${allPo.length}`);

// 10. KPIs derived, not hardcoded
const exec = (await call('/v2/managerial/executive-dashboard')).json;
const pnl = (await call('/v2/managerial/pnl')).json;
check('executive dashboard reports open POs with value', exec.active_purchase_orders > 0 && exec.total_sales_revenue > 0, `po=${exec.active_purchase_orders} revenue=${exec.total_sales_revenue}`);
check('gross margin derived from the P&L ledger', Number(exec.gross_margin_pct) === Number(pnl.gross_margin_pct) && Number(exec.gross_margin_pct) !== 15, `exec=${exec.gross_margin_pct}% pnl=${pnl.gross_margin_pct}%`);

// 11. finance cleanup path
r = await call(`/v2/finance/ar-invoices/${inv.id}`, { method: 'DELETE' });
check('AR invoice can be deleted (hard)', r.status === 200 && r.json?.deleted === true, `HTTP ${r.status}`);
const audit = (await call('/v2/finance/audit-trail')).json;
check('delete leaves an audit entry', Array.isArray(audit) && audit.some((a) => a.entity === 'AR invoice'), `${Array.isArray(audit) ? audit.length : 0} entries`);

// F4 + F7: cascade delete and consistent void semantics
const orphanSku = `E2E-ORPHAN-${Date.now()}`;
await call('/v2/master/products', { method: 'POST', body: { sku: orphanSku, name: orphanSku, uom: 'UNIT', category: 'COMPONENT', item_type: 'COMPONENT', cost_price: 1000, unit_price: 2000, stock: 1 } });
await call('/v2/scm/vendor-prices', { method: 'POST', body: { supplier_name: 'E2E QUOTE', sku: orphanSku, price: 1500 } });
const delProd = await call(`/v2/master/products/${orphanSku}`, { method: 'DELETE' });
const quotesLeft = list((await call('/v2/scm/vendor-prices')).json).filter((q) => q.sku === orphanSku).length;
check('product delete cascades to its vendor quotes', quotesLeft === 0 && delProd.json?.deleted === true, `quotes_left=${quotesLeft}`);

const soVoid = await call('/v2/outbound/sales-orders', { method: 'POST', body: { client_name: 'E2E VOID SO', items: [{ sku: 'E2E-RAM-01', qty: 1, unit_price: 900000 }] } });
const voidRes = await call(`/v2/outbound/sales-orders/${soVoid.json.id}`, { method: 'DELETE' });
const liveSo = list((await call('/v2/outbound/sales-orders')).json);
const archSo = list((await call('/v2/outbound/sales-orders?include_void=true')).json);
check('SO delete voids and stays auditable', voidRes.json?.voided === true && !liveSo.some((s) => s.id === soVoid.json.id) && archSo.some((s) => s.id === soVoid.json.id), `live=${liveSo.length} archive=${archSo.length}`);

const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) { console.log('FAILED:', failed.map((f) => f.name).join('; ')); process.exit(1); }
