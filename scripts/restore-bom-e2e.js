// Restore the BOM that ASM-ORD-2026-085 was built from (QA retest run 7, §4).
// Components and quantities come from that order's ASM_OUT movements; the HPP
// 2.650.000/unit equals the component costs (2.250.000) + labor/overhead 400.000.
import fs from 'node:fs';
import pg from 'pg';

const env = fs.readFileSync('/etc/moai-erp/env', 'utf8');
const url = (env.match(/^DATABASE_URL=(.*)$/m) || [])[1].trim().replace(/^['"]|['"]$/g, '');
const COMPANY = 'MECHANIC JAYA';
const SKU = 'E2E-PC-01';

const bom = {
  id: 'bom-e2e-pc-01-restored',
  version: 'v1.0',
  target_sku: SKU,
  product_name: 'E2E Prebuilt (SSD+RAM+PSU)',
  company_name: COMPANY,
  components: [
    { component_sku: 'E2E-SSD-01', qty: 1, scrap_pct: 0 },
    { component_sku: 'E2E-RAM-01', qty: 1, scrap_pct: 0 },
    { component_sku: 'E2E-PSU-01', qty: 1, scrap_pct: 0 }
  ],
  labor_cost: 250000,
  overhead_cost: 150000,
  note: 'Dipulihkan dari ASM-ORD-2026-085 (3 unit, HPP 2.650.000/unit)',
  restored_from: 'ASM-ORD-2026-085',
  created_at: new Date().toISOString()
};

const c = new pg.Client({ connectionString: url });
await c.connect();
const { rows } = await c.query("select data from v2_store where collection='boms'");
const list = rows[0].data;
const exists = list.some((b) => (b.company_name || '') === COMPANY && (b.target_sku || b.output_sku) === SKU);
if (exists) {
  console.log('BOM already present for', COMPANY, SKU, '- nothing to do');
} else {
  list.unshift(bom);
  await c.query("update v2_store set data=$1::jsonb, updated_at=now() where collection='boms'", [JSON.stringify(list)]);
  console.log('inserted', bom.id, 'boms now', list.length);
}
const check = (await c.query("select data from v2_store where collection='boms'")).rows[0].data
  .filter((b) => (b.company_name || '') === COMPANY);
console.log('MJ BOMs:', check.map((b) => b.target_sku).join(', '));
await c.end();
