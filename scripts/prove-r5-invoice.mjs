// Proof for QA run 5 (end-to-end BOM → invoice): invoice delivery, issuer/client
// billing identity, per-client payment terms, PPN, and legacy decimal repair.
// Usage: node scripts/prove-r5-invoice.mjs <base-api-url>
const BASE = process.argv[2];
if (!BASE) { console.error('usage: node scripts/prove-r5-invoice.mjs <base-api-url>'); process.exit(1); }

let token = null;
const call = async (path, { method = 'GET', body, auth = true, raw = false } = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth && token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (raw) return { status: res.status, text, contentType: res.headers.get('content-type') || '' };
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
};

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const stamp = Date.now();
const email = `qa.r5.${stamp}@moai.test`;
const company = `QA R5 ${stamp}`;
const SKU = `R5-PC-${String(stamp).slice(-5)}`;
const CLIENT = `R5 CLIENT ${stamp}`;

// 1. tenant + session
let r = await call('/auth/register', { method: 'POST', auth: false, body: { email, password: 'QaR5#2026', company_name: company, role: 'Admin' } });
check('register tenant', r.status === 201 || r.status === 200, `HTTP ${r.status}`);
r = await call('/auth/login', { method: 'POST', auth: false, body: { email, password: 'QaR5#2026' } });
token = r.json?.session?.token || r.json?.token;
check('login', Boolean(token && token.startsWith('moai_sess_')), `HTTP ${r.status}`);

// 2. Issuer profile starts empty and says what is missing (#2)
r = await call('/v2/company/profile');
const emptyProfile = r.json || {};
check('new tenant has an incomplete billing profile', emptyProfile.billing?.complete === false
  && Array.isArray(emptyProfile.billing?.missing) && emptyProfile.billing.missing.includes('npwp'),
  `missing=${(emptyProfile.billing?.missing || []).join(',')}`);

// 3. PPN validation
r = await call('/v2/company/profile', { method: 'PUT', body: { ppn_rate: 999 } });
check('ppn_rate out of range refused (400 PROFILE_BAD_PPN)', r.status === 400 && r.json?.code === 'PROFILE_BAD_PPN', `HTTP ${r.status} ${r.json?.code || ''}`);

// 4. Complete profile + PPN on
r = await call('/v2/company/profile', {
  method: 'PUT',
  body: {
    legal_name: 'PT MOAI RAKIT NUSANTARA',
    address: 'Jl. Raya Bogor No. 12', city: 'Bogor', postal_code: '16151',
    phone: '0251-123456', email: 'billing@moai.test',
    npwp: '01.234.567.8-901.000',
    bank_name: 'BCA', bank_account: '1234567890', bank_holder: 'PT MOAI RAKIT NUSANTARA',
    invoice_note: 'Pembayaran sesuai termin yang tertera.',
    ppn_enabled: true, ppn_rate: 11,
  },
});
const profile = r.json || {};
check('billing profile saves and reports complete', r.status === 200 && profile.billing?.complete === true
  && profile.npwp === '01.234.567.8-901.000' && profile.ppn_enabled === true && Number(profile.ppn_rate) === 11,
  `complete=${profile.billing?.complete} npwp=${profile.npwp} ppn=${profile.ppn_rate}`);

// 5. Master data: one sellable SKU + a client on NET 21 with NPWP + address (#2, #3)
await call('/v2/master/products', {
  method: 'POST',
  body: { sku: SKU, name: 'R5 PC BUILD', uom: 'UNIT', category: 'PREBUILT', item_type: 'PREBUILT', cost_price: 5000000, unit_price: 7000000, stock: 5, reorder_point: 2 },
});
r = await call('/v2/master/clients', {
  method: 'POST',
  body: {
    name: CLIENT, segment: 'corporate', contact: 'Rian', phone: '0812-0000-0000',
    email: 'ap@r5client.test', npwp: '09.876.543.2-109.000',
    billing_address: 'Jl. Sudirman Kav. 5, Jakarta 10220', payment_terms: 'NET 21',
  },
});
const client = r.json?.client || r.json;
check('client stores NPWP, billing address and NET 21', r.status < 300
  && client?.npwp === '09.876.543.2-109.000' && client?.payment_terms === 'NET 21'
  && String(client?.billing_address || '').includes('Sudirman'),
  `HTTP ${r.status} npwp=${client?.npwp} term=${client?.payment_terms}`);

// 6. SO → SJ → SHIPPED → DELIVERED, invoice is born from the note
r = await call('/v2/outbound/sales-orders', {
  method: 'POST',
  body: { client_name: CLIENT, items: [{ sku: SKU, qty: 2, unit_price: 7000000 }] },
});
const so = r.json;
r = await call('/v2/outbound/delivery-notes', { method: 'POST', body: { so_number: so?.so_number } });
const sj = r.json?.delivery_note;
await call(`/v2/outbound/delivery-notes/${sj?.id}/ship`, { method: 'POST' });
r = await call(`/v2/outbound/delivery-notes/${sj?.id}/deliver`, { method: 'POST' });
const inv = r.json?.invoice;
check('invoice is issued from the delivered note', Boolean(inv?.id) && inv?.sj_number === sj?.sj_number, `inv=${inv?.inv_no} sj=${inv?.sj_number}`);

// 7. Per-client terms win over NET 30 (#3)
const dueDiff = Math.round((new Date(inv?.due_date).getTime() - new Date(inv?.issue_date).getTime()) / 86400000);
check('due date follows the client NET 21, not the NET 30 default', inv?.term === 'NET 21' && Number(inv?.term_days) === 21 && dueDiff === 21,
  `term=${inv?.term} days=${inv?.term_days} issue=${inv?.issue_date} due=${inv?.due_date} (${dueDiff}d)`);

// 8. Billing identity is snapshotted on the invoice (#2)
check('invoice carries client NPWP + billing address', inv?.client_npwp === '09.876.543.2-109.000'
  && String(inv?.client_address || '').includes('Sudirman'),
  `npwp=${inv?.client_npwp} addr=${inv?.client_address || '(empty)'}`);

// 9. PPN is computed, not hand-written (#4)
const dpp = Number(inv?.dpp ?? inv?.amount);
const expectedTax = Math.round(dpp * 0.11);
check('PPN 11% is computed on DPP and added to the total', Number(inv?.tax_rate) === 11
  && Number(inv?.tax_amount) === expectedTax && Number(inv?.total) === dpp + expectedTax,
  `dpp=${dpp} tax=${inv?.tax_amount} (expected ${expectedTax}) total=${inv?.total}`);

// 10. Delivery path exists (was 404) (#1)
r = await call(`/v2/finance/ar-invoices/${inv?.id}/send`, { method: 'POST', body: { channel: 'email' } });
check('POST /ar-invoices/:id/send records the send (no 404)', r.status === 200
  && r.json?.success === true && Number(r.json?.invoice?.send_count) === 1
  && Boolean(r.json?.invoice?.sent_at) && r.json?.transport === 'recorded',
  `HTTP ${r.status} count=${r.json?.invoice?.send_count} to=${r.json?.to} transport=${r.json?.transport}`);

r = await call(`/v2/finance/ar-invoices/${inv?.id}/notify`, { method: 'POST', body: {} });
check('POST /ar-invoices/:id/notify records a reminder', r.status === 200 && Number(r.json?.reminder_count) === 1, `HTTP ${r.status} reminders=${r.json?.reminder_count}`);

// 11. Printable document
r = await call(`/v2/finance/ar-invoices/${inv?.id}/print?format=json`);
check('print view exposes invoice + issuer + billing status', r.status === 200
  && r.json?.issuer?.legal_name === 'PT MOAI RAKIT NUSANTARA' && r.json?.billing?.complete === true,
  `HTTP ${r.status} issuer=${r.json?.issuer?.legal_name}`);

const html = await call(`/v2/finance/ar-invoices/${inv?.id}/print?token=${encodeURIComponent(token)}`, { auth: false, raw: true });
const hasNpwp = html.text.includes('09.876.543.2-109.000') && html.text.includes('01.234.567.8-901.000');
const hasBank = html.text.includes('1234567890') && html.text.includes('BCA');
const hasPpn = /PPN\s*11%/.test(html.text) && html.text.includes(String(expectedTax).replace(/\B(?=(\d{3})+(?!\d))/g, '.'));
const hasAddress = html.text.includes('Sudirman');
check('printable invoice (HTML) shows both NPWP, bank account, PPN line and client address',
  html.status === 200 && /text\/html/.test(html.contentType) && hasNpwp && hasBank && hasPpn && hasAddress,
  `HTTP ${html.status} npwp=${hasNpwp} bank=${hasBank} ppn=${hasPpn} addr=${hasAddress}`);

const noToken = await call(`/v2/finance/ar-invoices/${inv?.id}/print`, { auth: false, raw: true });
check('print without token is refused (401)', noToken.status === 401, `HTTP ${noToken.status}`);

// 11a. Payment note copy (QA retest run 7 #7): the older sentence stored in a
// tenant profile must be upgraded, while a custom note stays untouched.
const LEGACY_NOTE = 'Pembayaran paling lambat pada tanggal jatuh tempo. Cantumkan nomor invoice pada berita transfer.';
await call('/v2/company/profile', { method: 'PUT', body: { invoice_note: LEGACY_NOTE } });
const upgradedPrint = await call(`/v2/finance/ar-invoices/${inv?.id}/print?token=${encodeURIComponent(token)}`, { auth: false, raw: true });
check('legacy payment note is upgraded to the transfer-proof sentence',
  upgradedPrint.text.includes('kirim bukti transfer ke bagian keuangan'),
  `contains_new=${upgradedPrint.text.includes('kirim bukti transfer ke bagian keuangan')}`);

await call('/v2/company/profile', { method: 'PUT', body: { invoice_note: 'Catatan kustom QA R7.' } });
const customPrint = await call(`/v2/finance/ar-invoices/${inv?.id}/print?token=${encodeURIComponent(token)}`, { auth: false, raw: true });
check('a custom payment note is printed verbatim',
  customPrint.text.includes('Catatan kustom QA R7.') && !customPrint.text.includes('kirim bukti transfer'),
  `custom=${customPrint.text.includes('Catatan kustom QA R7.')}`);

// 11b. Legacy invoices: identity/total/due date come from master data (run 6 #2/#4)
const LEGACY = `R5 LEGACY ${stamp}`;
r = await call('/v2/master/clients', {
  method: 'POST',
  body: { name: LEGACY, segment: 'retail', contact: 'Tono', phone: '0811-0000-0000', email: 'ap@legacy.test', payment_terms: 'NET 30' },
});
const legacyClient = r.json?.client || r.json;
r = await call('/v2/outbound/sales-orders', { method: 'POST', body: { client_name: LEGACY, items: [{ sku: SKU, qty: 1, unit_price: 7000000 }] } });
const soLegacy = r.json;
r = await call('/v2/outbound/delivery-notes', { method: 'POST', body: { so_number: soLegacy?.so_number } });
const sjLegacy = r.json?.delivery_note;
await call(`/v2/outbound/delivery-notes/${sjLegacy?.id}/ship`, { method: 'POST' });
r = await call(`/v2/outbound/delivery-notes/${sjLegacy?.id}/deliver`, { method: 'POST' });
const legacyInv = r.json?.invoice;
check('invoice issued before the client had NPWP/address has empty identity', legacyInv?.client_npwp === '' && legacyInv?.client_address === '',
  `npwp='${legacyInv?.client_npwp}' addr='${legacyInv?.client_address}'`);

const legacyPut = await call(`/v2/master/clients/${legacyClient?.id}`, {
  method: 'PUT',
  body: { npwp: '05.111.222.3-444.000', billing_address: 'Jl. Legacy 9, Bandung', payment_terms: 'NET 14' },
});
check('client master update accepted', legacyPut.status === 200 && legacyPut.json?.npwp === '05.111.222.3-444.000',
  `HTTP ${legacyPut.status} id=${legacyClient?.id} npwp=${legacyPut.json?.npwp} body=${JSON.stringify(legacyPut.json).slice(0, 140)}`);
const listed = (await call('/v2/finance/ar-invoices')).json || [];
const legacyRow = listed.find((x) => x.id === legacyInv?.id);
check('listing fills the missing identity from the client master', legacyRow?.client_npwp === '05.111.222.3-444.000'
  && String(legacyRow?.client_address || '').includes('Legacy 9') && legacyRow?.identity_from_master === true,
  `npwp=${legacyRow?.client_npwp} addr=${legacyRow?.client_address} from_master=${legacyRow?.identity_from_master}`);

check('the list flags the term mismatch instead of hiding it', legacyRow?.term_mismatch === true && legacyRow?.client_term === 'NET 14',
  `mismatch=${legacyRow?.term_mismatch} client_term=${legacyRow?.client_term} invoice_term=${legacyRow?.term}`);

const legacyPrint = await call(`/v2/finance/ar-invoices/${legacyInv?.id}/print?format=json`);
check('print view inherits the master identity too', legacyPrint.json?.invoice?.client_npwp === '05.111.222.3-444.000', `npwp=${legacyPrint.json?.invoice?.client_npwp}`);

r = await call('/v2/finance/ar-invoices/repair-billing?dry_run=true', { method: 'POST', body: {} });
const legChange = (r.json?.changes || []).find((c) => c.inv_no === legacyInv?.inv_no);
check('repair-billing finds the invoice and proposes due date from client term', r.status === 200 && r.json?.dry_run === true
  && Boolean(legChange) && legChange.patch.client_npwp === '05.111.222.3-444.000'
  && legChange.patch.term_days === 14,
  `count=${r.json?.count} patch=${JSON.stringify(legChange?.patch || {})}`);

r = await call('/v2/finance/ar-invoices/repair-billing?dry_run=false', { method: 'POST', body: {} });
const after = (await call('/v2/finance/ar-invoices')).json || [];
const fixed = after.find((x) => x.id === legacyInv?.id);
const fixedDue = Math.round((new Date(fixed?.due_date).getTime() - new Date(fixed?.issue_date).getTime()) / 86400000);
check('repair-billing persists identity + NET 14 due date on the unpaid invoice', r.status === 200
  && fixed?.client_npwp === '05.111.222.3-444.000' && Number(fixed?.term_days) === 14 && fixedDue === 14
  && typeof fixed?.total === 'number',
  `npwp=${fixed?.client_npwp} due=${fixed?.due_date} (${fixedDue}d) total=${fixed?.total} applied=${r.json?.count}`);

// 12. Legacy decimal balances can be repaired through the ledger (#5)
r = await call('/v2/inventory/normalize-counted?dry_run=true', { method: 'POST', body: {} });
check('normalize-counted reports decimals without touching stock', r.status === 200
  && r.json?.dry_run === true && Number(r.json?.count) === 0,
  `HTTP ${r.status} count=${r.json?.count}`);

// 12. Tax is derived on update too (QA run 7 #1): a client-supplied total must
//     not win over DPP x rate, otherwise PPN had to be PUT by hand.
r = await call(`/v2/finance/ar-invoices/${inv?.id}`, { method: 'PUT', body: { tax_rate: 12, total: 1 } });
const dppAfter = Number(r.json?.dpp || inv?.dpp || 0);
const expectedTax12 = Math.round(dppAfter * 0.12);
check('PUT tax_rate recomputes tax_amount from DPP', r.status === 200 && Number(r.json?.tax_amount) === expectedTax12,
  `HTTP ${r.status} dpp=${dppAfter} tax=${r.json?.tax_amount} expected=${expectedTax12}`);
check('client-supplied total is ignored, total = DPP + PPN',
  Number(r.json?.total) === dppAfter + expectedTax12, `total=${r.json?.total} expected=${dppAfter + expectedTax12}`);

const failed = results.filter((x) => !x.ok);
console.log('\n====================================================');
console.log(`  run-5 checks: ${results.length}   passed: ${results.length - failed.length}   failed: ${failed.length}`);
console.log('====================================================');
if (failed.length) {
  failed.forEach((f) => console.log(`  ✗ ${f.name} — ${f.detail || ''}`));
  process.exit(1);
}
