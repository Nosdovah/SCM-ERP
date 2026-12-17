#!/usr/bin/env node
// Proof for QA run 7 — findings #4 (BOM vanished from the collection) and the
// numbers behind #5/#6. Checks that parallel writes plus the 5 s hydrate cycle
// never drop a document, and that a BOM referenced by an assembly order survives.
//
// usage: node scripts/prove-r7-persistence.mjs http://127.0.0.1:8090/api

const base = (process.argv[2] || 'http://127.0.0.1:8090/api').replace(/\/$/, '');
const stamp = Date.now().toString(36).toUpperCase();
let pass = 0, fail = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

async function call(method, path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

const main = async () => {
  const email = `qa-r7-${stamp.toLowerCase()}@example.com`;
  const reg = await call('POST', '/auth/register', {
    email,
    password: `Qa!${stamp}`,
    company_name: `QA R7 ${stamp}`,
    name: 'QA R7'
  });
  const token = reg.json?.session?.token || reg.json?.token;
  check('Tenant QA dibuat', Boolean(token), `status ${reg.status}`);
  if (!token) return finish();

  const skus = Array.from({ length: 6 }, (_, i) => `R7-CMP-${stamp}-${i}`).map((sku, i) => ({
    sku: `R7-FG-${stamp}-${String.fromCharCode(65 + i)}`,
    name: `Item R7 ${i}`,
    uom: 'UNIT',
    stock: 0,
    category: 'QA7'
  }));
  const parts = skus.map((p, i) => ({
    sku: `R7-CMP-${stamp}-${i}`,
    name: `Komponen R7 ${i}`,
    uom: 'UNIT',
    stock: 20,
    category: 'QA7'
  }));
  await Promise.all([...skus, ...parts].map((p) => call('POST', '/v2/master/products', p, token)));

  // 1) Six BOMs written in parallel while reads keep triggering the hydrate cycle.
  const readStorm = (async () => {
    for (let i = 0; i < 12; i += 1) {
      await call('GET', '/v2/assembly/boms', undefined, token);
      await sleep(120);
    }
  })();
  const writes = await Promise.all(
    skus.map((p, i) => call('POST', '/v2/assembly/boms', {
      target_sku: p.sku,
      target_name: p.name,
      output_sku: p.sku,
      components: [{ sku: `R7-CMP-${stamp}-${i}`, qty: 2, uom: 'UNIT' }]
    }, token))
  );
  await readStorm;
  check('Enam BOM dibuat tanpa error', writes.every((w) => w.status === 201), writes.map((w) => w.status).join(','));

  const list1 = await call('GET', '/v2/assembly/boms', undefined, token);
  const got1 = (list1.json || []).filter((b) => String(b.target_sku || '').includes(stamp));
  check('Semua 6 BOM ada setelah tulis paralel', got1.length === 6, `ditemukan ${got1.length}`);
  const missing1 = skus.map((p) => p.sku).filter((s) => !got1.some((b) => b.target_sku === s));
  check('Tidak ada BOM yang hilang', missing1.length === 0, missing1.join(',') || 'lengkap');

  // 2) Wait past the hydrate TTL, then read again: this round-trips through the DB.
  await sleep(6500);
  const list2 = await call('GET', '/v2/assembly/boms', undefined, token);
  const got2 = (list2.json || []).filter((b) => String(b.target_sku || '').includes(stamp));
  check('BOM bertahan setelah hydrate dari database', got2.length === 6, `ditemukan ${got2.length}`);

  // 3) An assembly order pointing at a BOM must not remove that BOM.
  const target = skus[0].sku;
  const order = await call('POST', '/v2/assembly/orders', {
    target_sku: target,
    qty_to_build: 1,
    company_name: `QA R7 ${stamp}`
  }, token);
  check('Assembly order memakai BOM yang ada', order.status === 201 || order.status === 200,
    `status ${order.status}${order.json?.error ? ` · ${order.json.error}` : ''}`);
  const list3 = await call('GET', '/v2/assembly/boms', undefined, token);
  const still = (list3.json || []).some((b) => b.target_sku === target);
  check('BOM tetap ada setelah dipakai assembly order', still, target);

  // 3a) A single assembly order must be readable by id and by number, and must
  //     not leak across tenants.
  const detail = await call('GET', `/v2/assembly/orders/${order.json?.id}`, undefined, token);
  check('Assembly order detail by id answers 200', detail.status === 200 && detail.json?.id === order.json?.id,
    `status ${detail.status}`);
  const byNumber = await call('GET', `/v2/assembly/orders/${order.json?.assembly_number}`, undefined, token);
  check('Assembly order detail by number answers 200', byNumber.status === 200,
    `status ${byNumber.status} ${order.json?.assembly_number}`);
  const otherDetail = await call('GET', `/v2/assembly/orders/${order.json?.id}`, undefined, null);
  check('Assembly order detail without a session is refused', otherDetail.status === 401,
    `status ${otherDetail.status}`);

  // 3b) The restored E2E-PC-01 recipe must reproduce the documented HPP: three
  //     components (950k + 700k + 600k) plus 250k labor + 150k overhead = 2.65 jt.
  const hppParts = [
    { sku: `R7-HPP-SSD-${stamp}`, cost: 950000 },
    { sku: `R7-HPP-RAM-${stamp}`, cost: 700000 },
    { sku: `R7-HPP-PSU-${stamp}`, cost: 600000 }
  ];
  await Promise.all(hppParts.map((x) => call('POST', '/v2/master/products', {
    sku: x.sku, name: x.sku, uom: 'UNIT', stock: 5, cost_price: x.cost, category: 'QA7'
  }, token)));
  const hppFg = `R7-HPP-FG-${stamp}`;
  await call('POST', '/v2/master/products', { sku: hppFg, name: 'E2E Prebuilt restored', uom: 'UNIT', stock: 0, cost_price: 2650000, category: 'QA7' }, token);
  await call('POST', '/v2/assembly/boms', {
    target_sku: hppFg, target_name: 'E2E Prebuilt restored', output_sku: hppFg,
    labor_cost: 250000, overhead_cost: 150000,
    components: hppParts.map((x) => ({ component_sku: x.sku, qty: 1, scrap_pct: 0 }))
  }, token);
  const hppOrder = await call('POST', '/v2/assembly/orders', { target_sku: hppFg, qty_to_build: 1 }, token);
  check('restored E2E-PC-01 recipe rolls up to HPP 2.650.000/unit',
    hppOrder.status === 201 && Number(hppOrder.json?.total_cost) === 2650000,
    `status ${hppOrder.status} total_cost=${hppOrder.json?.total_cost}`);

  // 4) BOM recipes are per tenant: another company reusing the same SKU must not
  //    delete the first company's recipe (QA run 7 #4 reproduced exactly this).
  const other = await call('POST', '/auth/register', {
    email: `qa-r7b-${stamp.toLowerCase()}@example.com`,
    password: `Qa!${stamp}`,
    company_name: `QA R7B ${stamp}`,
    name: 'QA R7B'
  });
  const tokenB = other.json?.session?.token || other.json?.token;
  const own = (list3.json || []).find((b) => b.target_sku === target);
  const partB = `R7-CMP-${stamp}-9`;
  await call('POST', '/v2/master/products', {
    sku: partB, name: 'Komponen tenant B', uom: 'UNIT', stock: 0, category: 'QA7'
  }, tokenB);
  const clashB = await call('POST', '/v2/assembly/boms', {
    target_sku: target,
    target_name: 'Resep tenant B',
    components: [{ sku: partB, qty: 9, uom: 'UNIT' }]
  }, tokenB);
  check('Tenant B bisa membuat BOM dengan SKU yang sama', clashB.status === 201, `status ${clashB.status}`);
  const listA = await call('GET', '/v2/assembly/boms', undefined, token);
  const stillA = (listA.json || []).find((b) => b.target_sku === target);
  check('BOM tenant A tidak terhapus oleh tenant B', Boolean(stillA) && stillA.target_name !== 'Resep tenant B',
    stillA ? stillA.target_name : 'hilang');
  const listB = await call('GET', '/v2/assembly/boms', undefined, tokenB);
  check('Tenant B hanya melihat resepnya sendiri', (listB.json || []).length === 1
    && (listB.json || [])[0].target_name === 'Resep tenant B', `${(listB.json || []).length} BOM`);

  // 5) A guessed id from another tenant must not be editable.
  const crossPut = await call('PUT', `/v2/assembly/boms/${own?.id}`, { target_name: 'Dibajak' }, tokenB);
  check('PUT lintas tenant ditolak 404', crossPut.status === 404, `status ${crossPut.status}`);
  const afterPut = await call('GET', '/v2/assembly/boms', undefined, token);
  check('BOM tenant A utuh setelah percobaan PUT lintas tenant',
    (afterPut.json || []).find((b) => b.target_sku === target)?.target_name !== 'Dibajak');

  // 6) Numbers behind finding #5 (low-stock noise) and #6 (OTD 0 hari) come from
  //    real data; the API must return the zero-stock products so the card can
  //    explain them instead of hiding them.
  const products = await call('GET', '/v2/master/products', undefined, token);
  const zero = (products.json || []).filter((p) => Number(p.stock) === 0 && String(p.sku).startsWith('R7-FG-'));
  check('Produk stok 0 tetap dilaporkan apa adanya', zero.length === 6, `${zero.length} SKU`);

  finish();
};

function finish() {
  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => { console.error('ERROR', err); process.exit(1); });
