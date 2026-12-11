// Proves QA run-4 findings R1/R2/R3 against a live deployment.
// Usage: node scripts/prove-r1r2r3.mjs https://host/api
const BASE = process.argv[2];
if (!BASE) { console.error('usage: node prove-r1r2r3.mjs <base-api-url>'); process.exit(1); }

let token = null;
const call = async (path, { method = 'GET', body } = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
};
const list = (p) => (Array.isArray(p) ? p : p?.items || p?.data || p?.rows || []);
const out = [];
const check = (name, ok, detail) => { out.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`); };

const stamp = Date.now();
const tenant = `R14 QA ${stamp}`;
const reg = await call('/auth/register', { method: 'POST', body: { email: `r14.qa.${stamp}@moai.test`, password: 'QaPassw0rd!', company_name: tenant, name: 'QA R14' } });
if (!(reg.json?.session?.token || reg.json?.token)) { console.error('register failed', reg.status, reg.text.slice(0, 200)); process.exit(1); }
token = reg.json?.session?.token || reg.json?.token;

// ---- R1: negative qty rejected with 400, stock unchanged
const sku = `R14-PART-${stamp}`;
await call('/v2/master/products', { method: 'POST', body: { sku, name: 'R14 Part', uom: 'PCS', category: 'COMPONENT', item_type: 'COMPONENT', cost_price: 1000, unit_price: 2000, stock: 10 } });
const b1 = list((await call('/v2/master/products')).json).find((p) => p.sku === sku)?.stock;
const inNeg = await call('/v2/inventory/movements', { method: 'POST', body: { sku, movement_type: 'IN', qty: -3 } });
const outNeg = await call('/v2/inventory/movements', { method: 'POST', body: { sku, movement_type: 'OUT', qty: -2 } });
const a1 = list((await call('/v2/master/products')).json).find((p) => p.sku === sku)?.stock;
check('R1 IN qty −3 refused (400 MOV_BAD_QTY)', inNeg.status === 400 && inNeg.json?.code === 'MOV_BAD_QTY', `HTTP ${inNeg.status} ${inNeg.json?.code}`);
check('R1 OUT qty −2 refused (400 MOV_BAD_QTY)', outNeg.status === 400 && outNeg.json?.code === 'MOV_BAD_QTY', `HTTP ${outNeg.status} ${outNeg.json?.code}`);
check('R1 stock unchanged by rejected movements', Number(a1) === Number(b1), `${b1} -> ${a1}`);

// ---- R2: scrap build keeps counted stock whole
const compA = `R14-SSD-${stamp}`;
const compB = `R14-FAN-${stamp}`;
const fg = `R14-PC-${stamp}`;
await call('/v2/master/products', { method: 'POST', body: { sku: compA, name: 'R14 SSD', uom: 'PCS', category: 'COMPONENT', item_type: 'COMPONENT', cost_price: 1100000, unit_price: 1200000, stock: 10 } });
await call('/v2/master/products', { method: 'POST', body: { sku: compB, name: 'R14 FAN', uom: 'PCS', category: 'COMPONENT', item_type: 'COMPONENT', cost_price: 250000, unit_price: 300000, stock: 30 } });
await call('/v2/master/products', { method: 'POST', body: { sku: fg, name: 'R14 Build', uom: 'UNIT', category: 'PREBUILT', item_type: 'PREBUILT', cost_price: 0, unit_price: 7000000, stock: 0, is_serial: true, is_assembly: true } });
await call('/v2/assembly/boms', { method: 'POST', body: { target_sku: fg, name: 'R14 BOM', labor_cost: 50000, overhead_cost: 25000, components: [{ component_sku: compA, qty: 1, scrap_pct: 1 }, { component_sku: compB, qty: 2, scrap_pct: 0.5 }] } });
const order = await call('/v2/assembly/orders', { method: 'POST', body: { target_sku: fg, qty: 2 } });
const done = await call(`/v2/assembly/orders/${order.json?.id}/complete`, { method: 'POST' });
const prods = list((await call('/v2/master/products')).json);
const aStock = Number(prods.find((p) => p.sku === compA)?.stock);
const bStock = Number(prods.find((p) => p.sku === compB)?.stock);
check('R2 assembly complete answered 200', done.status === 200, `HTTP ${done.status} ${done.json?.code || ''}`);
check('R2 SSD stock whole after 2×1% scrap', Number.isInteger(aStock) && aStock === 10 - 3, `10 -> ${aStock} (ceil(2.02)=3)`);
check('R2 FAN stock whole after 4×0.5% scrap', Number.isInteger(bStock) && bStock === 30 - 5, `30 -> ${bStock} (ceil(4.02)=5)`);
check('R2 FG HPP rolled up (no 100% margin)', Number(done.json?.hpp_unit) > 0, `hpp=${done.json?.hpp_unit}`);

// ---- R3: voided PO stays auditable
const po = await call('/v2/scm/purchase-orders', { method: 'POST', body: { supplier_name: `R14 SUPPLIER ${stamp}`, items: [{ sku: compA, qty: 2, unit_price: 1100000 }] } });
await call(`/v2/scm/purchase-orders/${po.json?.id}`, { method: 'DELETE' });
const livePo = list((await call('/v2/scm/purchase-orders')).json);
const allPo = list((await call('/v2/scm/purchase-orders?include_void=true')).json);
const arch = allPo.find((x) => x.id === po.json?.id);
check('R3 voided PO excluded from KPI list', !livePo.some((x) => x.id === po.json?.id), `live=${livePo.length}`);
check('R3 voided PO still visible in the archive', Boolean(arch) && String(arch.status).toUpperCase() === 'VOID', `status=${arch?.status} voided_at=${arch?.voided_at || '—'}`);
check('R3 archived PO keeps its value', Number(arch?.total) === 2200000, `total=${arch?.total}`);

const failed = out.filter((o) => !o.ok);
console.log(`\n${out.length - failed.length}/${out.length} checks passed`);
process.exit(failed.length ? 1 : 0);
