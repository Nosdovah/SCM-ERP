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
const listOf = (r) => Array.isArray(r?.json) ? r.json : (r?.json?.items || r?.json?.products || []);

(async () => {
  const email = `qa4.probe.${tag}@moai.test`;
  const company = `QA4 PROBE ${tag}`;
  await call('/auth/register', 'POST', { email, password: 'QaProbe#2026', company_name: company, role: 'Admin' });
  const login = await call('/auth/login', 'POST', { email, password: 'QaProbe#2026' });
  const token = login.json?.session?.token || login.json?.token;
  ok('login', Boolean(token), `status=${login.status}`);
  const H = (p, m, b) => call(p, m, b, token);
  const products = async () => listOf(await H('/v2/master/products'));
  const stockOf = async (sku) => Number((await products()).find((p) => p.sku === sku)?.stock || 0);

  // --- O1: deterministic debundle by assembly order -------------------------
  const comp = `QA4-COMP-${tag}`;
  const fg = `QA4-FG-${tag}`;
  let r = await H('/v2/master/products', 'POST', { sku: comp, name: 'Komponen QA4', stock: 10, cost_price: 1000 });
  ok('component create 201', r.status === 201, `status=${r.status}`);
  r = await H('/v2/master/products', 'POST', { sku: fg, name: 'Rakitan QA4', stock: 0, is_serial: true, unit_price: 15000, cost_price: 0 });
  ok('finished good create 201', r.status === 201, `status=${r.status}`);
  r = await H('/v2/assembly/boms', 'POST', {
    target_sku: fg, target_name: 'Rakitan QA4',
    components: [{ sku: comp, qty: 2 }], labor_cost: 1000, overhead_cost: 500
  });
  ok('BOM create 201', r.status === 201, `status=${r.status}`);
  const orderRes = await H('/v2/assembly/orders', 'POST', { target_sku: fg, qty: 2 });
  ok('assembly order create 201', orderRes.status === 201 && Boolean(orderRes.json?.assembly_number), `status=${orderRes.status}`);
  const orderId = orderRes.json?.id;
  const assemblyNo = orderRes.json?.assembly_number;
  const done = await H(`/v2/assembly/orders/${encodeURIComponent(orderId)}/complete`, 'POST', {});
  ok('assembly order complete 200', done.status === 200 && done.json?.order?.status === 'COMPLETED', `status=${done.status}`);
  const builtSerials = done.json?.serials || done.json?.order?.serials || [];
  ok('two built serials created', builtSerials.length === 2, `serials=${builtSerials.join(',')}`);

  r = await H('/v2/assembly/debundle', 'POST', { assembly_number: assemblyNo, qty: 3 });
  ok('debundle over remaining rejected 409', r.status === 409 && r.json?.code === 'ASM_DEBUNDLE_LIMIT', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/assembly/debundle', 'POST', { assembly_number: `ASM-NOPE-${tag}`, qty: 1 });
  ok('debundle unknown order rejected 404', r.status === 404 && r.json?.code === 'ASM_ORDER_NOT_FOUND', `status=${r.status} code=${r.json?.code}`);
  r = await H('/v2/assembly/debundle', 'POST', { assembly_number: assemblyNo, qty: 1, prebuilt_sku: 'SKU-LAIN' });
  ok('debundle wrong sku rejected 409', r.status === 409 && r.json?.code === 'ASM_SKU_MISMATCH', `status=${r.status} code=${r.json?.code}`);

  const beforeComp = await stockOf(comp);
  const beforeFg = await stockOf(fg);
  r = await H('/v2/assembly/debundle', 'POST', { assembly_number: assemblyNo, qty: 1 });
  ok('debundle 1 unit -> 200', r.status === 200 && r.json?.success === true, `status=${r.status}`);
  ok('debundle returns requested sku/assembly', r.json?.prebuilt_sku === fg && r.json?.assembly_number === assemblyNo, `sku=${r.json?.prebuilt_sku} asm=${r.json?.assembly_number}`);
  ok('debundle reduces FG by 1', await stockOf(fg) === beforeFg - 1, `before=${beforeFg} after=${await stockOf(fg)}`);
  ok('debundle restores BOM components (+2)', await stockOf(comp) === beforeComp + 2, `before=${beforeComp} after=${await stockOf(comp)}`);
  ok('debundle records ASM_OUT + ASM_IN movements', (r.json?.movements || []).some((m) => m.movement_type === 'ASM_OUT') && (r.json?.movements || []).some((m) => m.movement_type === 'ASM_IN'), `movements=${(r.json?.movements || []).length}`);
  const serialsAfter = listOf(await H('/v2/inventory/serials')).filter((s) => s.sku === fg && s.ref_doc === assemblyNo);
  ok('debundled serial marked DEBUNDLED', serialsAfter.filter((s) => s.status === 'DEBUNDLED').length === 1, `statuses=${serialsAfter.map((s) => s.status).join(',')}`);

  r = await H('/v2/assembly/debundle', 'POST', { target_serial: builtSerials[1] });
  ok('debundle by target_serial -> 200', r.status === 200 && r.json?.qty === 1, `status=${r.status} qty=${r.json?.qty}`);
  ok('debundle finishes remaining stock', await stockOf(fg) === 0, `fg=${await stockOf(fg)}`);
  r = await H('/v2/assembly/debundle', 'POST', { assembly_number: assemblyNo, qty: 1 });
  ok('debundle again rejected 409', r.status === 409 && ['ASM_ALREADY_DEBUNDLED', 'ASM_DEBUNDLE_LIMIT'].includes(r.json?.code), `status=${r.status} code=${r.json?.code}`);

  // --- L2: waves live in their own collection -------------------------------
  r = await H('/v2/outbound/pick-tasks/wave', 'POST', { order_ids: ['SO-A'], total_lines: 1 });
  const legacyWaveId = r.json?.wave_task?.id;
  ok('legacy wave endpoint creates a wave', r.status === 201 && Boolean(legacyWaveId), `status=${r.status} id=${legacyWaveId}`);
  r = await H('/v2/outbound/waves');
  let waves = listOf(r);
  ok('GET waves contains legacy-created wave', r.status === 200 && waves.some((w) => w.id === legacyWaveId), `count=${waves.length}`);
  r = await H('/v2/outbound/pick-tasks');
  const picks = listOf(r);
  ok('GET pick-tasks excludes waves', r.status === 200 && !picks.some((p) => /^wave-/.test(String(p.id || ''))), `count=${picks.length}`);
  r = await H('/v2/outbound/waves', 'POST', { order_ids: ['SO-B', 'SO-C'], total_lines: 2 });
  ok('POST waves create -> 201', r.status === 201 && Boolean(r.json?.wave?.id), `status=${r.status}`);
  const newWaveId = r.json?.wave?.id;
  waves = listOf(await H('/v2/outbound/waves'));
  ok('GET waves includes new wave', waves.some((w) => w.id === newWaveId), `count=${waves.length}`);

  // --- O3/O4: SO detail and consistent line total ---------------------------
  const soRes = await H('/v2/outbound/sales-orders', 'POST', {
    client_name: 'Klien QA4', items: [{ sku: comp, qty: 2, unit_price: 5000 }]
  });
  const so = soRes.json || {};
  ok('SO create has line_total and total', soRes.status === 201 && Number(so.items?.[0]?.line_total) === 10000 && Number(so.items?.[0]?.total) === 10000, `line_total=${so.items?.[0]?.line_total} total=${so.items?.[0]?.total}`);
  ok('SO header total_amount 10000', Number(so.total_amount) === 10000 && Number(so.total) === 10000, `total_amount=${so.total_amount}`);
  r = await H(`/v2/outbound/sales-orders/${encodeURIComponent(so.so_number || so.id)}`);
  ok('GET SO detail by so_number -> 200', r.status === 200 && r.json?.so_number === so.so_number, `status=${r.status}`);
  ok('SO detail items expose total and related arrays', Number(r.json?.items?.[0]?.total) === 10000 && Number(r.json?.total_amount) === 10000 && Array.isArray(r.json?.delivery_notes) && Array.isArray(r.json?.ar_invoices), `total=${r.json?.items?.[0]?.total} total_amount=${r.json?.total_amount} dn=${Array.isArray(r.json?.delivery_notes)} inv=${Array.isArray(r.json?.ar_invoices)}`);
  r = await H(`/v2/outbound/sales-orders/${encodeURIComponent(`NOPE-${tag}`)}`);
  ok('GET unknown SO -> 404', r.status === 404 && r.json?.code === 'SO_NOT_FOUND', `status=${r.status} code=${r.json?.code}`);

  // --- O2: placeholder profile blocks invoice send/print --------------------
  r = await H('/v2/company/profile', 'PUT', {
    legal_name: 'PT DUMMY QA4', address: 'Jl. Contoh Dummy No. 1', city: 'Jakarta', postal_code: '12345',
    phone: '021-0000-0000', email: `billing.${tag}@moai.test`, npwp: '00.000.000.0-000.000',
    bank_name: 'Bank Contoh (Dummy)', bank_account: '000000000000', bank_holder: 'PT DUMMY QA4',
    ppn_enabled: false, ppn_rate: 0
  });
  ok('dummy profile reports placeholder', r.status === 200 && r.json?.billing?.complete === false && r.json?.billing?.placeholder === true && (r.json?.billing?.placeholder_fields || []).includes('npwp'), `status=${r.status} complete=${r.json?.billing?.complete} placeholder=${r.json?.billing?.placeholder}`);
  const sj = await H('/v2/outbound/delivery-notes', 'POST', { so_number: so.so_number });
  const sjId = sj.json?.delivery_note?.id;
  const ship = await H(`/v2/outbound/delivery-notes/${encodeURIComponent(sjId)}/ship`, 'POST', {});
  const delivered = await H(`/v2/outbound/delivery-notes/${encodeURIComponent(sjId)}/deliver`, 'POST', {});
  const inv = delivered.json?.invoice || {};
  ok('invoice created from delivery', delivered.status === 200 && Boolean(inv.id), `status=${delivered.status} inv=${inv.id}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(inv.id)}/send`, 'POST', {});
  ok('send invoice blocked by placeholder -> 409', r.status === 409 && r.json?.code === 'COMPANY_PROFILE_PLACEHOLDER', `status=${r.status} code=${r.json?.code}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(inv.id)}/print`);
  ok('print invoice blocked by placeholder -> 409', r.status === 409 && r.json?.code === 'COMPANY_PROFILE_PLACEHOLDER', `status=${r.status}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(inv.id)}/notify`, 'POST', {});
  ok('reminder blocked by placeholder -> 409', r.status === 409 && r.json?.code === 'COMPANY_PROFILE_PLACEHOLDER', `status=${r.status}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(inv.id)}/print?preview=1&format=json`);
  ok('preview print allowed with ?preview=1', r.status === 200 && Boolean(r.json?.invoice), `status=${r.status}`);

  r = await H('/v2/company/profile', 'PUT', {
    legal_name: 'PT QA EMPAT NUSANTARA', address: 'Jl. Raya QA No. 10', city: 'Bogor', postal_code: '16151',
    phone: '0251-123456', email: `billing.real.${tag}@moai.test`, npwp: '01.234.567.8-901.000',
    bank_name: 'BCA', bank_account: '1234567890', bank_holder: 'PT QA EMPAT NUSANTARA',
    ppn_enabled: true, ppn_rate: 11
  });
  ok('real profile clears placeholder', r.status === 200 && r.json?.billing?.complete === true && r.json?.billing?.placeholder === false, `complete=${r.json?.billing?.complete} placeholder=${r.json?.billing?.placeholder}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(inv.id)}/print?format=json`);
  ok('print invoice allowed with real profile', r.status === 200 && Boolean(r.json?.invoice), `status=${r.status}`);
  r = await H(`/v2/finance/ar-invoices/${encodeURIComponent(inv.id)}/send`, 'POST', { to: `ap.${tag}@moai.test` });
  ok('send invoice allowed with real profile', r.status === 200, `status=${r.status}`);

  console.log(`\nProbe QA4: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
