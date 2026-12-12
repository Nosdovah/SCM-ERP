// Pure KPI helpers extracted from Analytics.jsx so the numbers QA argues about
// (scrap percentage, low-stock rule, master-data completeness, OTD timestamps)
// can be tested without a browser. `scripts/prove-r9-analytics-math.mjs` covers
// these functions directly.

export const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

// scrap_pct is a percentage per component. Weighting by qty twice (once for the
// average, once by dividing by 100) is what showed 0,11% instead of 10,94%
// (QA Analytics F1).
export function scrapMetrics(boms = []) {
  let weighted = 0;
  let requiredQty = 0;
  let components = 0;
  let componentTotal = 0;
  boms.forEach((bom) => {
    (bom.components || bom.items || []).forEach((c) => {
      const qty = num(c.qty ?? c.qty_required);
      const pct = num(c.scrap_pct);
      requiredQty += qty;
      weighted += qty * pct;
      if (pct > 0) components += 1;
      componentTotal += 1;
    });
  });
  const pct = requiredQty > 0 ? (weighted / requiredQty) * 100 : null;
  return {
    pct,
    qty: pct == null ? 0 : (requiredQty * pct) / 100,
    requiredQty,
    components,
    componentTotal
  };
}

// Stock exactly on the reorder point already has to be reordered, and using `<=`
// keeps the card in step with the SKU list QA compares it to (QA Analytics F3).
export function isLowStock(product, threshold) {
  return num(product?.stock) <= num(threshold);
}

// The tooltip promises cost and price, so a zero cost/price counts as incomplete
// (QA Analytics F4).
export function dataAccuracyPercent(products = []) {
  if (!products.length) return 0;
  const textFields = ['sku', 'name', 'uom', 'category'];
  const complete = products.filter((p) => textFields.every((f) => p[f] != null && String(p[f]).trim() !== '')
    && num(p.cost_price) > 0 && num(p.unit_price) > 0).length;
  return (complete / products.length) * 100;
}

// The API writes timezone-less stamps by slicing `toISOString()`; they are UTC
// wall clock. A real ISO string keeps its offset. Date-only values are midnight
// UTC. Mixing these conventions produced negative lead times (QA Analytics F2).
export function parseAppTimestamp(value) {
  if (!value) return null;
  const s = String(value).trim();
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
  let iso = s;
  if (!hasTz) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) iso = `${s}T00:00:00Z`;
    else iso = `${s.replace(' ', 'T')}${/:\d{2}$/.test(s) ? ':00' : ''}Z`;
  }
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}
