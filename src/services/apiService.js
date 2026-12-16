// Centralized REST API Service for MOAI ERP v2.0 Operations Modules
const BASE_URL = '/api';

// QA-02 fix: forward the active Supabase/demo session token so the API can
// authenticate the caller. Falls back to no header for local dev.
const getAuthToken = () => {
  try {
    const token = localStorage.getItem('moai_auth_token');
    if (token && token !== 'undefined' && token !== 'null') return token;
  } catch (err) {
    console.debug('[REST API] Unable to read auth token', err);
  }
  return null;
};

// Multi-tenant: read the logged-in company from the session so every request
// can be scoped server-side to that tenant.
const getCompanyName = () => {
  try {
    const s = JSON.parse(localStorage.getItem('moai_auth_session') || 'null');
    return (s && s.user && s.user.user_metadata && s.user.user_metadata.company_name) || '';
  } catch {
    return '';
  }
};

const periodQuery = ({ from, to } = {}) => {
  const q = new URLSearchParams();
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  const s = q.toString();
  return s ? `?${s}` : '';
};

const withCompany = (url) => {
  const c = getCompanyName();
  if (!c) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}company_name=${encodeURIComponent(c)}`;
};

const fetchJson = async (url, options = {}) => {
  try {
    const token = getAuthToken();
    const res = await fetch(`${BASE_URL}${withCompany(url)}`, {
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers || {})
      },
      ...options
    });
    if (res.status === 401) {
      console.warn(`[REST API] 401 Unauthorized on ${url} — session may have expired`);
      return null;
    }
    if (!res.ok) {
      console.warn(`[REST API] HTTP ${res.status} on ${url}`);
      return null;
    }
    const contentType = res.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
      return await res.json();
    }
    return null;
  } catch (err) {
    console.warn(`[REST API] Network error on ${url}:`, err.message);
    return null;
  }
};

// Strict variant used by the master-data CRUD calls: throws an Error carrying
// the server's message + HTTP status instead of silently returning null, so the
// UI can tell the user *why* a save/delete was rejected (409 duplicate, 404
// not-found, 400 validation…).
const fetchJsonStrict = async (url, options = {}) => {
  const token = getAuthToken();
  const res = await fetch(`${BASE_URL}${withCompany(url)}`, {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    },
    ...options
  });
  const contentType = res.headers.get('content-type');
  const body = contentType && contentType.includes('application/json') ? await res.json() : null;
  if (!res.ok) {
    const err = new Error((body && (body.error || body.message)) || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
};

// Generic UPDATE (PUT /:id) + DELETE (soft-void; ?hard=true to remove) for the
// reference/config/transactional v2 collections. Every module + feature exposes
// a full create/read/update/delete surface in the client.
const crud = (base) => ({
  update: (id, data) => fetchJson(`${base}/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
  remove: (id, hard = false) => fetchJson(`${base}/${encodeURIComponent(id)}${hard ? '?hard=true' : ''}`, { method: 'DELETE' }),
});

export const apiService = {
  // Modul 1: Inventory Management & Serial Registry
  inventory: {
    getBalances: () => fetchJson('/v2/inventory/balances'),
    getSerials: () => fetchJson('/v2/inventory/serials'),
    postSerial: (data) => fetchJson('/v2/inventory/serials', { method: 'POST', body: JSON.stringify(data) }),
    getMovements: () => fetchJson('/v2/inventory/movements'),
    postMovement: (data) => fetchJson('/v2/inventory/movements', { method: 'POST', body: JSON.stringify(data) }),
    getAging: () => fetchJson('/v2/inventory/aging'),
    getTransfers: () => fetchJson('/v2/inventory/transfers'),
    postTransfer: (data) => fetchJson('/v2/inventory/transfers', { method: 'POST', body: JSON.stringify(data) }),
    getAdjustments: () => fetchJson('/v2/inventory/adjustments'),
    postAdjustment: (data) => fetchJson('/v2/inventory/adjustments', { method: 'POST', body: JSON.stringify(data) }),
    // Bulk absolute stock setup: { items: [{ sku, qty, bin_code? }], reason?, note? }
    setStockSetup: (data) => fetchJson('/v2/inventory/stock-setup', { method: 'POST', body: JSON.stringify(data) }),
    getRMACases: () => fetchJson('/v2/inventory/rma'),
    postRMA: (data) => fetchJson('/v2/inventory/rma', { method: 'POST', body: JSON.stringify(data) }),
    serialCrud: crud('/v2/inventory/serials'),
    rmaCrud: crud('/v2/inventory/rma'),
    transferCrud: crud('/v2/inventory/transfers'),
    adjustmentCrud: crud('/v2/inventory/adjustments')
  },

  // Modul 2: Supply Chain Management (SCM) & Inbound
  scm: {
    // VOID documents stay auditable: the KPI lists keep excluding them, but the
    // PO screen can ask for the archive (QA R3).
    getPurchaseOrders: (includeVoid = false) => fetchJson(`/v2/scm/purchase-orders${includeVoid ? '?include_void=true' : ''}`),
    createPurchaseOrder: (data) => fetchJson('/v2/scm/purchase-orders', { method: 'POST', body: JSON.stringify(data) }),
    getRequisitions: () => fetchJson('/v2/scm/requisitions'),
    createRequisition: (data) => fetchJson('/v2/scm/requisitions', { method: 'POST', body: JSON.stringify(data) }),
    convertRequisition: (id) => fetchJson(`/v2/scm/requisitions/${id}/convert`, { method: 'POST' }),
    getGoodsReceipts: () => fetchJson('/v2/scm/goods-receipts'),
    // Strict: a document that fails to save must say why (QA F3 — the receiving
    // form returned null on 400 and the UI silently did nothing).
    createGoodsReceipt: (data) => fetchJsonStrict('/v2/scm/goods-receipts', { method: 'POST', body: JSON.stringify(data) }),
    getQCInspections: () => fetchJson('/v2/scm/qc-inspections'),
    qcAction: (id, data) => fetchJsonStrict(`/v2/scm/qc-inspections/${encodeURIComponent(id)}/action`, { method: 'POST', body: JSON.stringify(data) }),
    getRTV: () => fetchJson('/v2/scm/rtv'),
    createRTV: (data) => fetchJson('/v2/scm/rtv', { method: 'POST', body: JSON.stringify(data) }),
    shipRTV: (id) => fetchJson(`/v2/scm/rtv/${id}/ship`, { method: 'POST' }),
    getVendorPrices: () => fetchJson('/v2/scm/vendor-prices'),
    createVendorPrice: (data) => fetchJson('/v2/scm/vendor-prices', { method: 'POST', body: JSON.stringify(data) }),
    poCrud: crud('/v2/scm/purchase-orders'),
    reqCrud: crud('/v2/scm/requisitions'),
    grnCrud: crud('/v2/scm/goods-receipts'),
    vendorCrud: crud('/v2/scm/vendor-prices'),
    rtvCrud: crud('/v2/scm/rtv')
  },

  // Modul 3: Bill of Materials (BOM) & Assembly Engine
  assembly: {
    getBOMs: () => fetchJson('/v2/assembly/boms'),
    createBOM: (data) => fetchJson('/v2/assembly/boms', { method: 'POST', body: JSON.stringify(data) }),
    getOrders: () => fetchJson('/v2/assembly/orders'),
    createOrder: (data) => fetchJson('/v2/assembly/orders', { method: 'POST', body: JSON.stringify(data) }),
    // POST is the documented action; PATCH stays as a compatibility alias.
    completeOrder: (id) => fetchJsonStrict(`/v2/assembly/orders/${id}/complete`, { method: 'POST' }),
    debundle: (data) => fetchJson('/v2/assembly/debundle', { method: 'POST', body: JSON.stringify(data) }),
    simulate: (data) => fetchJson('/v2/assembly/simulate', { method: 'POST', body: JSON.stringify(data) }),
    bomCrud: crud('/v2/assembly/boms'),
    orderCrud: crud('/v2/assembly/orders')
  },

  // Modul 4: Outbound / Sales & Fulfillment
  outbound: {
    getSalesOrders: () => fetchJson('/v2/outbound/sales-orders'),
    createSalesOrder: (data) => fetchJson('/v2/outbound/sales-orders', { method: 'POST', body: JSON.stringify(data) }),
    getDeliveryNotes: () => fetchJson('/v2/outbound/delivery-notes'),
    // Strict variants surface the server message (a silent 4xx looked like the
    // form simply doing nothing — QA F3 / run 3 §3.1).
    createDeliveryNote: (data) => fetchJsonStrict('/v2/outbound/delivery-notes', { method: 'POST', body: JSON.stringify(data) }),
    pickDeliveryNote: (id) => fetchJsonStrict(`/v2/outbound/delivery-notes/${encodeURIComponent(id)}/pick`, { method: 'POST' }),
    shipDeliveryNote: (id) => fetchJsonStrict(`/v2/outbound/delivery-notes/${encodeURIComponent(id)}/ship`, { method: 'POST' }),
    deliverDeliveryNote: (id) => fetchJsonStrict(`/v2/outbound/delivery-notes/${encodeURIComponent(id)}/deliver`, { method: 'POST' }),
    getPackTasks: () => fetchJson('/v2/outbound/pack-tasks'),
    createPackTask: (data) => fetchJson('/v2/outbound/pack-tasks', { method: 'POST', body: JSON.stringify(data) }),
    getPickTasks: () => fetchJson('/v2/outbound/pick-tasks'),
    createPickTask: (data) => fetchJsonStrict('/v2/outbound/pick-tasks', { method: 'POST', body: JSON.stringify(data) }),
    completePickTask: (id, data = {}) => fetchJsonStrict(`/v2/outbound/pick-tasks/${encodeURIComponent(id)}/complete`, { method: 'POST', body: JSON.stringify(data) }),
    wavePicking: (data) => fetchJsonStrict('/v2/outbound/pick-tasks/wave', { method: 'POST', body: JSON.stringify(data) }),
    soCrud: crud('/v2/outbound/sales-orders'),
    pickCrud: crud('/v2/outbound/pick-tasks'),
    packCrud: crud('/v2/outbound/pack-tasks'),
    dnCrud: crud('/v2/outbound/delivery-notes')
  },

  // Modul 5: Finance & Costing
  finance: {
    getCOGS: () => fetchJson('/v2/finance/cogs'),
    getAPBills: () => fetchJson('/v2/finance/ap-bills'),
    payAPBill: (id) => fetchJson(`/v2/finance/ap-bills/${id}/pay`, { method: 'POST' }),
    getARInvoices: () => fetchJson('/v2/finance/ar-invoices'),
    // Invoice delivery: recorded send/reminder plus a printable document.
    sendARInvoice: (id, data = {}) => fetchJsonStrict(`/v2/finance/ar-invoices/${encodeURIComponent(id)}/send`, { method: 'POST', body: JSON.stringify(data) }),
    notifyARInvoice: (id, data = {}) => fetchJsonStrict(`/v2/finance/ar-invoices/${encodeURIComponent(id)}/notify`, { method: 'POST', body: JSON.stringify(data) }),
    arInvoicePrintData: (id) => fetchJson(`/v2/finance/ar-invoices/${encodeURIComponent(id)}/print?format=json`),
    // Legacy invoices: fill billing identity/total/due date from master data.
    repairARBilling: (apply = false) => fetchJsonStrict(`/v2/finance/ar-invoices/repair-billing?dry_run=${apply ? 'false' : 'true'}`, { method: 'POST', body: '{}' }),
    // A new tab cannot send the Authorization header, so the token rides along.
    arInvoicePrintUrl: (id) => {
      const token = getAuthToken() || '';
      const company = getCompanyName();
      const q = new URLSearchParams({ token });
      if (company) q.set('company_name', company);
      return `${BASE_URL}/v2/finance/ar-invoices/${encodeURIComponent(id)}/print?${q.toString()}`;
    },
    reconcileARInvoice: (id) => fetchJson(`/v2/finance/ar-invoices/${id}/pay`, { method: 'POST' }),
    getWarrantyTickets: () => fetchJson('/v2/finance/warranty-tickets'),
    createWarrantyTicket: (data) => fetchJson('/v2/finance/warranty-tickets', { method: 'POST', body: JSON.stringify(data) }),
    apCrud: crud('/v2/finance/ap-bills'),
    arCrud: crud('/v2/finance/ar-invoices'),
    paymentCrud: crud('/v2/finance/payments'),
    warrantyCrud: crud('/v2/finance/warranty-tickets')
  },

  // Modul 6: Master Data v2.0
  masterData: {
    getProducts: () => fetchJson('/v2/master/products'),
    createProduct: (data) => fetchJsonStrict('/v2/master/products', { method: 'POST', body: JSON.stringify(data) }),
    updateProduct: (id, data) => fetchJsonStrict(`/v2/master/products/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteProduct: (id) => fetchJsonStrict(`/v2/master/products/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    getBins: () => fetchJson('/v2/master/bins'),
    createBin: (data) => fetchJson('/v2/master/bins', { method: 'POST', body: JSON.stringify(data) }),
    getWarehouses: () => fetchJson('/v2/master/warehouses'),
    createWarehouse: (data) => fetchJsonStrict('/v2/master/warehouses', { method: 'POST', body: JSON.stringify(data) }),
    getZones: () => fetchJson('/v2/master/zones'),
    createZone: (data) => fetchJsonStrict('/v2/master/zones', { method: 'POST', body: JSON.stringify(data) }),
    updateZone: (id, data) => fetchJsonStrict(`/v2/master/zones/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteZone: (id) => fetchJsonStrict(`/v2/master/zones/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    productCrud: crud('/v2/master/products'),
    binCrud: crud('/v2/master/bins'),
    warehouseCrud: crud('/v2/master/warehouses'),
    zoneCrud: crud('/v2/master/zones'),

    // ---- Master entities: full CRUD (Brands / Suppliers / Clients) --------
    // DELETE archives by default; pass hard=true to remove a record that is not
    // referenced by any transaction. GET hides archived rows unless asked.
    getBrands: (opts = {}) => fetchJson(`/v2/master/brands${opts.includeArchived ? '?include_archived=true' : ''}`),
    createBrand: (data) => fetchJsonStrict('/v2/master/brands', { method: 'POST', body: JSON.stringify(data) }),
    updateBrand: (id, data) => fetchJsonStrict(`/v2/master/brands/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteBrand: (id, hard = false) => fetchJsonStrict(`/v2/master/brands/${encodeURIComponent(id)}${hard ? '?hard=true' : ''}`, { method: 'DELETE' }),
    restoreBrand: (id) => fetchJsonStrict(`/v2/master/brands/${encodeURIComponent(id)}/restore`, { method: 'POST', body: '{}' }),

    getSuppliers: (opts = {}) => fetchJson(`/v2/master/suppliers${opts.includeArchived ? '?include_archived=true' : ''}`),
    createSupplier: (data) => fetchJsonStrict('/v2/master/suppliers', { method: 'POST', body: JSON.stringify(data) }),
    updateSupplier: (id, data) => fetchJsonStrict(`/v2/master/suppliers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteSupplier: (id, hard = false) => fetchJsonStrict(`/v2/master/suppliers/${encodeURIComponent(id)}${hard ? '?hard=true' : ''}`, { method: 'DELETE' }),
    restoreSupplier: (id) => fetchJsonStrict(`/v2/master/suppliers/${encodeURIComponent(id)}/restore`, { method: 'POST', body: '{}' }),

    getClients: (opts = {}) => fetchJson(`/v2/master/clients${opts.includeArchived ? '?include_archived=true' : ''}`),
    createClient: (data) => fetchJsonStrict('/v2/master/clients', { method: 'POST', body: JSON.stringify(data) }),
    updateClient: (id, data) => fetchJsonStrict(`/v2/master/clients/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteClient: (id, hard = false) => fetchJsonStrict(`/v2/master/clients/${encodeURIComponent(id)}${hard ? '?hard=true' : ''}`, { method: 'DELETE' }),
    restoreClient: (id) => fetchJsonStrict(`/v2/master/clients/${encodeURIComponent(id)}/restore`, { method: 'POST', body: '{}' })
  },

  // Modul 6: Managerial, Billing & Analytics (executive dashboard, P&L, worker KPIs)
  managerial: {
    // `{from,to}` narrows the same reporting basis on the server, so the UI never
    // recomputes P&L locally (QA Modul 6 F1/F4).
    getExecutiveDashboard: (params = {}) => fetchJson(`/v2/managerial/executive-dashboard${periodQuery(params)}`),
    getPnl: (params = {}) => fetchJson(`/v2/managerial/pnl${periodQuery(params)}`),
    getWorkerPerformance: (params = {}) => fetchJson(`/v2/managerial/worker-performance${periodQuery(params)}`)
  },

  // Activity feed for the TopNav notification bell.
  // Replaces the legacy client-side Supabase realtime channel on `order_history`.
  notifications: {
    list: () => fetchJson('/v2/notifications')
  },

  // Runtime health — used by the shell banner to tell the operator when the
  // store is in-memory (writes lost on cold start, QA Round 4 CRITICAL-2).
  system: {
    health: async () => {
      const res = await fetch(`${BASE_URL}/health`, { headers: { Accept: 'application/json' } });
      return res.json();
    }
  },

  // Auth + tenant directory. These replace direct Supabase SDK calls in the UI
  // (QA Round 4 HIGH-3: Settings crashed the whole app because the SDK client is
  // null whenever VITE_SUPABASE_* is unset).
  auth: {
    demo: (payload = {}) => fetchJsonStrict('/auth/demo', { method: 'POST', body: JSON.stringify(payload) }),
    login: (email, password) => fetchJsonStrict('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
    // Strict: a network blip or a 5xx while the server boots must not look like
    // "not authenticated", otherwise the UI logs the user out silently.
    me: () => fetchJsonStrict('/auth/me'),
    updateProfile: (data) => fetchJsonStrict('/auth/profile', { method: 'PUT', body: JSON.stringify(data) })
  },

  company: {
    list: () => fetchJson('/companies'),
    users: () => fetchJson('/company-users'),
    addUser: (data) => fetchJsonStrict('/company-users', { method: 'POST', body: JSON.stringify(data) }),
    removeUser: (id) => fetchJsonStrict(`/company-users/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    // Issuer/billing block for invoices: address, NPWP, bank, PPN (QA run 5 #2/#4).
    profile: () => fetchJson('/v2/company/profile'),
    saveProfile: (data) => fetchJsonStrict('/v2/company/profile', { method: 'PUT', body: JSON.stringify(data) })
  }
};
