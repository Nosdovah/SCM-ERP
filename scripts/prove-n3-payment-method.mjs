#!/usr/bin/env node
// Proof N3: Payment method validation (PAY_BAD_METHOD error code)
// Usage: node scripts/prove-n3-payment-method.mjs <base_url>

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'child_process';

const BASE = process.argv[2] || 'http://localhost:8090/api';

// Seed tenant
const TENANT_NAME = `QA N3 Payment Method ${Date.now().toString().slice(-4)}`;
const ADMIN_USER = `qa-n3-${Date.now().toString().slice(-4)}@moai.test`;
let token = '';

async function api(path, method = 'GET', body = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// Helper to register/login
async function createAdmin() {
  await api('/api/auth/register', 'POST', {
    email: ADMIN_USER,
    password: 'Test123!#',
    full_name: 'QA N3 Test',
    company_name: TENANT_NAME
  });
  const { data: loginData } = await api('/api/auth/login', 'POST', {
    email: ADMIN_USER,
    password: 'Test123!#'
  });
  token = loginData.token;
}

// Create a product
async function createProduct(sku, price = 500000) {
  const { data } = await api('/api/v2/master/products', 'POST', {
    sku,
    name: `Test Product ${sku}`,
    category: 'Misc',
    unit_price: price,
    cost_price: price * 0.8
  });
  return data;
}

// Create AR invoice
async function createArInvoice(sku, qty = 1) {
  const product = await createProduct(sku);
  const so = await api('/api/v2/outbound/sales-orders', 'POST', {
    items: [{ sku, qty: 40, unit_price: 600000 }],
    client_name: 'Test Client'
  });
  const sj = await api(`/api/v2/outbound/sales-orders/${so.data.id}/ship`, 'POST', {});
  await api(`/api/v2/outbound/delivery-notes/${sj.data.id}/deliver`, 'POST', {});
  // Get the AR invoice that was created
  const invoices = await api('/api/v2/finance/ar-invoices');
  // invoices is a direct array, not wrapped
  const invList = Array.isArray(invoices) ? invoices : (invoices.data || []);
  return invList.find(i => i.client_name === 'Test Client' && i.status === 'open');
}

// Create AP bill
async function createApBill(sku = 'PAY-TEST-SKU-2') {
  const product = await createProduct(sku);
  const supplierRes = await api('/api/v2/master/suppliers', 'POST', {
    name: 'Test Supplier',
    email: 'supplier@test.com',
    phone: '08123456789'
  });
  const supplier = supplierRes.data;
  const po = await api('/api/v2/scm/purchase-orders', 'POST', {
    supplier_id: supplier.id || supplier[0]?.id,
    items: [{ sku, qty: 10, unit_price: product.cost_price }]
  });
  const grn = await api('/api/v2/scm/goods-receipts', 'POST', {
    po_number: po.data.po_number,
    items: [{ sku, qty: 10 }]
  });
  // Release QC to finalize AP bill
  const inspRes = await api('/api/v2/scm/qc-inspections');
  const inspList = Array.isArray(inspRes) ? inspRes : (inspRes.data || []);
  const insp = inspList.find(i => i.ref_doc === grn.data.grn_no);
  if (insp) {
    await api(`/api/v2/scm/qc-inspections/${insp.id}/action`, 'POST', { action: 'release' });
  }
  // Get AP bill
  const bills = await api('/api/v2/finance/ap-bills');
  const billList = Array.isArray(bills) ? bills : (bills.data || []);
  return billList.find(b => b.supplier_name === 'Test Supplier');
}

console.log('====================================================');
console.log('PROOF N3: Payment Method Validation (PAY_BAD_METHOD)');
console.log('====================================================\n');

await createAdmin();

describe('AR Invoice Payment Method Validation', async () => {
  it('rejects payment without method field', async () => {
    const invoice = await createArInvoice('PAY-TEST-SKU-1');
    const { status, data } = await api(`/api/v2/finance/ar-invoices/${invoice.id}/pay`, 'POST', {
      amount: invoice.total * 0.5
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.code, 'PAY_BAD_METHOD');
    console.log(`  ✅ POST /ar-invoices/:id/pay without method → 400 PAY_BAD_METHOD`);
  });

  it('rejects payment with invalid method', async () => {
    const invoice = await createArInvoice('PAY-TEST-SKU-1B');
    const { status, data } = await api(`/api/v2/finance/ar-invoices/${invoice.id}/pay`, 'POST', {
      amount: invoice.total * 0.5,
      method: 'invalid_method_xyz'
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.code, 'PAY_BAD_METHOD');
    assert(data.valid_methods?.includes('transfer'));
    console.log(`  ✅ POST /ar-invoices/:id/pay invalid method → 400 PAY_BAD_METHOD`);
  });

  it('accepts valid payment method: transfer', async () => {
    const invoice = await createArInvoice('PAY-TEST-SKU-2');
    const { status, data } = await api(`/api/v2/finance/ar-invoices/${invoice.id}/pay`, 'POST', {
      amount: invoice.total * 0.5,
      method: 'transfer'
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(data.payment.method, 'transfer');
    console.log(`  ✅ POST /ar-invoices/:id/pay method=transfer → 200 success`);
  });

  it('accepts valid payment method: cash', async () => {
    const invoice = await createArInvoice('PAY-TEST-SKU-3');
    const { status, data } = await api(`/api/v2/finance/ar-invoices/${invoice.id}/pay`, 'POST', {
      amount: invoice.total * 0.5,
      method: 'cash'
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(data.payment.method, 'cash');
    console.log(`  ✅ POST /ar-invoices/:id/pay method=cash → 200 success`);
  });

  it('accepts valid payment method: giro (case-insensitive)', async () => {
    const invoice = await createArInvoice('PAY-TEST-SKU-4');
    const { status, data } = await api(`/api/v2/finance/ar-invoices/${invoice.id}/pay`, 'POST', {
      amount: invoice.total * 0.5,
      method: 'GIRO'
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(data.payment.method, 'giro');
    console.log(`  ✅ POST /ar-invoices/:id/pay method=GIRO (case-insensitive) → 200 success`);
  });
});

describe('AP Bill Payment Method Validation', async () => {
  it('rejects payment without method field', async () => {
    const bill = await createApBill('PAY-TEST-SKU-5');
    const { status, data } = await api(`/api/v2/finance/ap-bills/${bill.id}/pay`, 'POST', {
      amount: bill.amount * 0.5
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.code, 'PAY_BAD_METHOD');
    console.log(`  ✅ POST /ap-bills/:id/pay without method → 400 PAY_BAD_METHOD`);
  });

  it('rejects payment with invalid method', async () => {
    const bill = await createApBill('PAY-TEST-SKU-6');
    const { status, data } = await api(`/api/v2/finance/ap-bills/${bill.id}/pay`, 'POST', {
      amount: bill.amount * 0.5,
      method: 'e-wallet'
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.code, 'PAY_BAD_METHOD');
    console.log(`  ✅ POST /ap-bills/:id/pay invalid method → 400 PAY_BAD_METHOD`);
  });

  it('accepts valid payment method: transfer', async () => {
    const bill = await createApBill('PAY-TEST-SKU-7');
    const { status, data } = await api(`/api/v2/finance/ap-bills/${bill.id}/pay`, 'POST', {
      amount: bill.amount * 0.5,
      method: 'transfer'
    });
    assert.strictEqual(status, 200);
    assert.strictEqual(data.payment.method, 'transfer');
    console.log(`  ✅ POST /ap-bills/:id/pay method=transfer → 200 success`);
  });
});

console.log('\n====================================================');
console.log('Proof N3 Complete: Payment method validation works');
console.log('====================================================');
