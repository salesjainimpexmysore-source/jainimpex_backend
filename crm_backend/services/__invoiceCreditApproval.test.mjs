/**
 * Invoice credit approval vs. the Sales Order's overlimit approval.
 *
 * THE BUG THIS PINS
 * A dealer over the credit limit gets a Sales Order raised as `Pending`, and a
 * Super Admin approves it. The approved figure is the order's GOODS value plus
 * existing exposure — it cannot contain service charges, because those are typed
 * on the invoice afterwards.
 *
 * Invoice approval then compared the WHOLE invoice total against that figure. So
 * adding ₹590 of freight to an approved order failed with
 * "Cannot approve invoice - adjusted exposure exceeds the amount approved on
 * Sales Order SO-2026-0016" — and because no invoice-level credit approval route
 * exists, that invoice could never be approved at all.
 *
 * The rule now: the approval covers the GOODS; service charges travel with it.
 * A real goods increase still fails, which is what the check was built for.
 *
 * Run: node services/__invoiceCreditApproval.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateOrderApprovalCoverage } from './dealerCreditService.js';

let passed = 0;
let failed = 0;
const check = (label, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${label}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${label}`);
    console.error(`       ${err.message}`);
    process.exitCode = 1;
  }
};
const section = (name) => console.log(`\n--- ${name} ---`);

// The scenario from the screenshot, in numbers.
// Limit ₹1,00,000 · existing exposure ₹90,000 · order goods ₹15,000.
const LIMIT = 100000;
const EXISTING = 90000;
const ORDER_GOODS = 15000;
const APPROVED_EXPOSURE = EXISTING + ORDER_GOODS; // ₹1,05,000 stored at approval

console.log('\n--- the reported bug: service charges on an approved order ---');

check('an invoice with service charges is now covered by the order approval', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: ORDER_GOODS + 590, // goods + freight + GST on it
    serviceChargesTotal: 590
  });
  assert.equal(result.goodsAmount, ORDER_GOODS, 'goods must exclude the charges');
  assert.equal(result.goodsExposure, APPROVED_EXPOSURE);
  assert.equal(result.covered, true, 'the approved order must be approvable');
});

check('the old comparison would have rejected that same invoice', () => {
  // This is what the code used to do: whole total vs the approved figure.
  const oldProjected = EXISTING + (ORDER_GOODS + 590);
  assert.equal(oldProjected > APPROVED_EXPOSURE + 0.01, true,
    'sanity: the historical comparison really did fail');
});

check('a large service charge also rides along (documented trade-off)', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: ORDER_GOODS + 50000,
    serviceChargesTotal: 50000
  });
  assert.equal(result.covered, true);
});

check('coverage is identical with and without service charges', () => {
  const withCharges = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: ORDER_GOODS + 590,
    serviceChargesTotal: 590
  });
  const withoutCharges = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: ORDER_GOODS,
    serviceChargesTotal: 0
  });
  assert.equal(withCharges.covered, withoutCharges.covered);
});

console.log('\n--- the protection that must survive ---');

check('a price increase on the invoice is still rejected', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: 16000 + 590, // goods went up by ₹1,000
    serviceChargesTotal: 590
  });
  assert.equal(result.covered, false, 'a goods increase must not ride on the approval');
  assert.equal(result.overflow, 1000, 'the overflow must name the goods amount');
});

check('a quantity increase is rejected the same way', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: 22500, // 50% more goods
    serviceChargesTotal: 0
  });
  assert.equal(result.covered, false);
  assert.equal(result.overflow, 7500);
});

check('no approval on the order means no coverage', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: null,
    existingExposure: EXISTING,
    invoiceTotalAmount: ORDER_GOODS + 590,
    serviceChargesTotal: 590
  });
  assert.equal(result.covered, false, 'an unapproved order must never pass');
  assert.equal(result.approvedOrderExposure, null);
});

check('a partial-dispatch invoice is covered', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: 5000 + 590, // only part of the order shipped
    serviceChargesTotal: 590
  });
  assert.equal(result.covered, true);
});

check('other exposure rising after approval invalidates the cover', () => {
  // A second order for the same dealer consumed headroom in between.
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING + 4000,
    invoiceTotalAmount: ORDER_GOODS + 590,
    serviceChargesTotal: 590
  });
  assert.equal(result.covered, false, 'live exposure growth must still bite');
  assert.equal(result.overflow, 4000);
});

console.log('\n--- rounding ---');

check('exactly at the approved amount is covered', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: ORDER_GOODS,
    serviceChargesTotal: 0
  });
  assert.equal(result.covered, true);
});

check('one paisa over is absorbed by the tolerance', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: ORDER_GOODS + 0.01,
    serviceChargesTotal: 0
  });
  assert.equal(result.covered, true);
});

check('two paise over is rejected', () => {
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: ORDER_GOODS + 0.02,
    serviceChargesTotal: 0
  });
  assert.equal(result.covered, false);
  assert.equal(result.overflow, 0.02);
});

check('float noise in the subtraction does not leak into the overflow', () => {
  // 15000.1 - 0.1 is 15000.000000000002 in IEEE754. The goods amount must still
  // read as exactly 15000, or a genuine on-the-limit invoice would be rejected.
  const result = evaluateOrderApprovalCoverage({
    approvedOrderExposure: APPROVED_EXPOSURE,
    existingExposure: EXISTING,
    invoiceTotalAmount: 15000.1,
    serviceChargesTotal: 0.1
  });
  assert.equal(result.goodsAmount, 15000);
  assert.equal(result.goodsExposure, APPROVED_EXPOSURE);
  assert.equal(result.covered, true);
});

console.log('\n--- the controller actually uses it ---');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INVOICE = fs.readFileSync(
  path.join(ROOT, 'controllers', 'dealerInvoiceController.js'),
  'utf8'
);

check('invoice approval calls evaluateOrderApprovalCoverage', () => {
  assert.ok(/evaluateOrderApprovalCoverage\(/.test(INVOICE),
    'the controller does not use the shared coverage rule');
});

check('it is given the service-charge split, not just the total', () => {
  const idx = INVOICE.indexOf('evaluateOrderApprovalCoverage(');
  const call = INVOICE.slice(idx, idx + 400);
  assert.ok(/invoiceTotalAmount/.test(call) && /serviceChargesTotal/.test(call),
    'the call must pass both the total and the charges');
});

check('the error message names the goods overflow', () => {
  assert.ok(/goods value exceeds the amount approved on Sales Order/.test(INVOICE),
    'the message still blames the whole invoice');
});

console.log(`\n================ ${passed} passed, ${failed} failed ================`);
