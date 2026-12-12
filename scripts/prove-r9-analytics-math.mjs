#!/usr/bin/env node
// Unit proof for the KPI maths QA audited on #/analytics (no server needed).
// usage: node scripts/prove-r9-analytics-math.mjs
import { scrapMetrics, isLowStock, dataAccuracyPercent, parseAppTimestamp } from '../src/utils/kpiMath.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail += 1; console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};
const near = (a, b, eps = 0.005) => Math.abs(a - b) <= eps;

// F1 — QA's own fixture: QA3-PC-01 SSD 1% (qty 1) + FAN 0,5% (qty 2), plus
// QC2-PC-01 MB 1% (qty 1) + PSU 0,5% (qty 2) → 4/30 components, weighted 4.
const boms = [
  { components: [{ qty: 1, scrap_pct: 1 }, { qty: 2, scrap_pct: 0.5 }] }, // 2 weighted / 3 qty
  { components: [{ qty: 1, scrap_pct: 1 }, { qty: 2, scrap_pct: 0.5 }] } // 2 weighted / 3 qty
];
const scrap = scrapMetrics(boms);
check('Scrap percentage is a percentage, not a ratio (≈66,67% for QA fixture, 10,94% scale)',
  near(scrap.pct, (4 / 6) * 100), `pct=${scrap.pct.toFixed(2)}`);
check('Scrap qty is in units, not 100× too small', near(scrap.qty, (6 * scrap.pct) / 100),
  `qty=${scrap.qty.toFixed(3)} of ${scrap.requiredQty} required`);
check('Scrap component counts reflect components with scrap_pct > 0',
  scrap.components === 4 && scrap.componentTotal === 4, `${scrap.components}/${scrap.componentTotal}`);
const single = scrapMetrics([{ components: [{ qty: 1, scrap_pct: 1 }, { qty: 2, scrap_pct: 0.5 }] }]);
check('Single BOM with 1% + 0,5% (qty 2) reads 66,67%', near(single.pct, 200 / 3),
  `pct=${single.pct.toFixed(2)}`);
check('No components → no percentage', scrapMetrics([]).pct === null);

// F3 — low stock is inclusive of the threshold.
check('Stock below the reorder point is low', isLowStock({ stock: 2 }, 5));
check('Stock exactly on the reorder point is low (inclusive)',
  isLowStock({ stock: 5 }, 5) && isLowStock({ stock: 3 }, 3));
check('Stock above the reorder point is not low', !isLowStock({ stock: 6 }, 5));
check('Zero stock is low', isLowStock({ stock: 0 }, 1));

// F4 — master data accuracy counts cost/price > 0.
const products = [
  { sku: 'A', name: 'A', uom: 'UNIT', category: 'X', cost_price: 10, unit_price: 20 },
  { sku: 'B', name: 'B', uom: 'UNIT', category: 'X', cost_price: 0, unit_price: 20 },
  { sku: 'C', name: 'C', uom: 'UNIT', category: 'X', cost_price: 10, unit_price: 0 },
  { sku: 'D', name: 'D', uom: 'UNIT', category: 'X', cost_price: 10, unit_price: 20 }
];
check('Products with zero cost or zero price are incomplete (50% for the fixture)',
  near(dataAccuracyPercent(products), 50), `accuracy=${dataAccuracyPercent(products)}`);
check('Empty product list reports 0%, not NaN', dataAccuracyPercent([]) === 0);

// F2 — timestamp parsing: date-only and "YYYY-MM-DD HH:mm" are UTC wall clock.
const a = parseAppTimestamp('2026-12-11');
const b = parseAppTimestamp('2026-12-11 15:59');
const c = parseAppTimestamp('2026-12-11T15:59:00.000Z');
check('Date-only parses as UTC midnight', a === Date.parse('2026-12-11T00:00:00Z'), `${a}`);
check('Timezone-less "YYYY-MM-DD HH:mm" parses as UTC', b === c,
  `legacy=${new Date(b).toISOString()} iso=${new Date(c).toISOString()}`);
check('Lead time from a date-only start is reproducible (15,983 h)',
  near((c - a) / 3600000, 15.983, 0.01), `${((c - a) / 3600000).toFixed(3)} h`);
check('A real ISO stamp keeps its offset', parseAppTimestamp('2026-12-11T15:59:00+07:00') === Date.parse('2026-12-11T08:59:00Z'));
check('Garbage in → null out', parseAppTimestamp('not-a-date') === null && parseAppTimestamp('') === null);

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail === 0 ? 0 : 1);
