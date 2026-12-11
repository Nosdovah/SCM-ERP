#!/usr/bin/env node
/**
 * Remove QA simulation leftovers from the local store.
 *
 * Usage: node scripts/qa-cleanup.js "MECHANIC JAYA" "QA SUITE 1796971115745"
 *
 * The QA report (MOAI_ERP_QA_Simulasi_KPI) lists the rows created while testing
 * an end-to-end cycle: fake AR invoices of Rp 168.000.000, three demo delivery
 * notes, the test PO/GRN/BOM/assembly/SO chain and their movements. Those rows
 * are deleted per tenant, treating untagged rows as demo data unless they match
 * the fake-invoice fingerprint.
 *
 * Run it with the service stopped (it rewrites whole collections and the running
 * process would re-persist its in-memory copy on the next write).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Client } = pg;
const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_AR_AMOUNT = 168000000;
const targets = process.argv.slice(2).map((s) => s.trim()).filter(Boolean);
if (!targets.length) {
  console.error('usage: node scripts/qa-cleanup.js "<company name>" ["<company name>" ...]');
  process.exit(1);
}
const wanted = new Set(targets.map((t) => t.toUpperCase()));

const COLLECTIONS = [
  'ar_invoices', 'ap_bills', 'delivery_notes', 'sales_orders', 'purchase_orders',
  'goods_receipts', 'qc_inspections', 'assembly_orders', 'boms', 'rtv_cases',
  'movements', 'serials', 'products', 'product_operational', 'pick_tasks', 'pack_tasks'
];

const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const report = { at: new Date().toISOString(), tenants: targets, removed: {} };

for (const collection of COLLECTIONS) {
  const { rows } = await client.query('select data from v2_store where collection = $1', [collection]);
  if (!rows.length) continue;
  const data = rows[0].data;
  if (!Array.isArray(data)) continue;

  const keep = [];
  const dropped = [];
  for (const row of data) {
    const owner = String(row?.company_name || '').toUpperCase();
    const ownTenant = owner && wanted.has(owner);
    const fakeInvoice = collection === 'ar_invoices' && !owner && Number(row?.amount) === FAKE_AR_AMOUNT;
    if (ownTenant || fakeInvoice) dropped.push(row);
    else keep.push(row);
  }

  if (dropped.length) {
    await client.query(
      'update v2_store set data = $2::jsonb, updated_at = now() where collection = $1',
      [collection, JSON.stringify(keep)]
    );
    report.removed[collection] = dropped.map((r) => ({
      id: r.id || null,
      number: r.inv_no || r.bill_no || r.sj_number || r.so_number || r.po_number || r.gr_number || r.sku || null,
      amount: r.amount ?? r.total ?? null,
      company_name: r.company_name || null
    }));
  }
}

// Orphan reference data: a quote that points at a deleted SKU keeps counting as
// "vendor savings" until it is pruned (QA F4). Runs after the tenant purge.
const productsRow = await client.query('select data from v2_store where collection = $1', ['products']);
const quotesRow = await client.query('select data from v2_store where collection = $1', ['vendor_prices']);
const liveProducts = Array.isArray(productsRow.rows[0]?.data) ? productsRow.rows[0].data : [];
const quotes = Array.isArray(quotesRow.rows[0]?.data) ? quotesRow.rows[0].data : [];
const skuSet = new Set(
  liveProducts.map((p) => `${String(p.company_name || '').toUpperCase()}::${String(p.sku || '')}`)
);
const keptQuotes = [];
const orphanQuotes = [];
for (const q of quotes) {
  const key = `${String(q.company_name || '').toUpperCase()}::${String(q.sku || '')}`;
  if (q.sku && !skuSet.has(key)) orphanQuotes.push(q);
  else keptQuotes.push(q);
}
if (orphanQuotes.length) {
  await client.query(
    'update v2_store set data = $2::jsonb, updated_at = now() where collection = $1',
    ['vendor_prices', JSON.stringify(keptQuotes)]
  );
  report.removed.vendor_prices = orphanQuotes.map((q) => ({
    id: q.id || null, number: q.sku || null, amount: q.price ?? null, company_name: q.company_name || null,
  }));
}

const out = path.join(here, '..', 'artifacts', `qa-cleanup-${Date.now()}.json`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(report, null, 2));
const total = Object.values(report.removed).reduce((a, list) => a + list.length, 0);
console.log(`removed ${total} rows from ${Object.keys(report.removed).length} collections`);
for (const [c, list] of Object.entries(report.removed)) console.log(`  ${c}: ${list.length}`);
console.log(`report: ${out}`);
await client.end();
