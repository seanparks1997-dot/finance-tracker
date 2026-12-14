import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amortize, simulateDebts, payoffVsKeep, projectTarget } from '../calc.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

test('amortize matches a standard 60-month car loan', () => {
  // $30,000 at 6% for 60 months -> payment 579.98, total interest ~4,799
  const r = amortize(30000, 6, 579.98);
  assert.equal(r.months, 60);
  near(r.totalInterest, 4799, 2, 'interest');
});

test('amortize with 0% APR', () => {
  const r = amortize(1200, 0, 100);
  assert.equal(r.months, 12);
  assert.equal(r.totalInterest, 0);
});

test('amortize detects a payment that never covers interest', () => {
  const r = amortize(10000, 24, 150); // interest is 200/mo
  assert.equal(r.feasible, false);
});

test('extra payments shorten the loan and cut interest', () => {
  const base = amortize(30000, 6, 579.98);
  const extra = amortize(30000, 6, 579.98, 200);
  assert.ok(extra.months < base.months);
  assert.ok(extra.totalInterest < base.totalInterest);
});

const loans = [
  { id: 'card', name: 'Card', balance: 3000, apr: 22, payment: 100 },
  { id: 'truck', name: 'Truck', balance: 18000, apr: 8, payment: 450 },
  { id: 'small', name: 'Small', balance: 800, apr: 5, payment: 50 },
];

test('snowball pays the smallest balance first', () => {
  const r = simulateDebts(loans, 300, 'snowball');
  assert.equal(r.order[0].id, 'small');
});

test('avalanche pays the highest APR first and costs the least interest', () => {
  const av = simulateDebts(loans, 300, 'avalanche');
  const sb = simulateDebts(loans, 300, 'snowball');
  const min = simulateDebts(loans, 300, 'minimum');
  assert.equal(av.order[0].id, 'card');
  assert.ok(av.totalInterest <= sb.totalInterest);
  assert.ok(av.totalInterest < min.totalInterest);
  assert.ok(av.months < min.months);
});

test('single loan with no extra matches amortize', () => {
  const sim = simulateDebts([{ id: 'a', name: 'A', balance: 30000, apr: 6, payment: 579.98 }], 0, 'avalanche');
  const am = amortize(30000, 6, 579.98);
  assert.equal(sim.months, am.months);
  near(sim.totalInterest, am.totalInterest, 0.05, 'interest');
});

test('payoffVsKeep: plenty of cash -> pay it off', () => {
  const r = payoffVsKeep({
    balance: 12000, apr: 7.5, payment: 400, insFull: 180, insLiability: 80,
    cash: 40000, monthlyExpenses: 5000, efMonths: 3, savingsApy: 4,
  });
  assert.equal(r.tone, 'good');
  assert.equal(r.insSavingsMonthly, 100);
  assert.equal(r.freedMonthly, 500);
  // first-year interest about 800 + 1200 insurance on 12k ≈ 16.7%
  assert.ok(r.effectiveReturnPct > 15 && r.effectiveReturnPct < 18, String(r.effectiveReturnPct));
  assert.equal(r.efShortfall, 0);
});

test('payoffVsKeep: payoff would drain emergency fund', () => {
  const r = payoffVsKeep({
    balance: 12000, apr: 7.5, payment: 400, insFull: 180, insLiability: 80,
    cash: 20000, monthlyExpenses: 5000, efMonths: 3, savingsApy: 4,
  });
  assert.equal(r.tone, 'warning');
  assert.equal(r.efShortfall, 7000);
  assert.equal(r.monthsToRebuild, 14);
  assert.equal(r.partial.lumpSum, 5000);
  assert.ok(r.partial.interestSaved > 0);
});

test('payoffVsKeep: not enough cash', () => {
  const r = payoffVsKeep({ balance: 12000, apr: 7.5, payment: 400, cash: 5000 });
  assert.equal(r.tone, 'warning');
  assert.ok(r.cashAfter < 0);
});

test('projectTarget on a steady climb', () => {
  const day = 86400000;
  const pts = [0, 1, 2, 3].map((i) => ({ t: i * 30 * day, v: 1000 + i * 500 }));
  const r = projectTarget(pts, 4000);
  assert.equal(r.status, 'ontrack');
  near((r.date.getTime() - pts[3].t) / day, 90, 1, 'days to target');
});

test('projectTarget detects going the wrong way and paid-off debt', () => {
  const day = 86400000;
  const down = [0, 1, 2].map((i) => ({ t: i * 30 * day, v: 1000 - i * 100 }));
  assert.equal(projectTarget(down, 5000).status, 'offtrack');
  assert.equal(projectTarget([{ t: 0, v: 0 }], 0).status, 'done');
  assert.equal(projectTarget(down, 0).status, 'ontrack');
});

import { incomeForMonth, monthSummary, variableIncomeStats, shiftMonthKey } from '../calc.js';

const me = { id: 'me', name: 'Paycheck', kind: 'fixed', amount: 4200 };
const wife = { id: 'w', name: 'Subbing', kind: 'variable', amount: 1500 };
const months = {
  '2026-09': { income: { w: 1200 } },
  '2026-10': { income: { w: 1800 } },
  '2026-11': { income: { w: 1500, me: 4500 }, bills: { elec: 260 } },
};

test('fixed income uses its usual amount unless the month is overridden', () => {
  assert.deepEqual(incomeForMonth(me, '2026-12', months), { value: 4200, isEstimate: false, entered: false });
  assert.equal(incomeForMonth(me, '2026-11', months).value, 4500);
});

test('variable income: entered value wins, otherwise recent average as an estimate', () => {
  assert.equal(incomeForMonth(wife, '2026-10', months).value, 1800);
  const est = incomeForMonth(wife, '2026-12', months);
  assert.equal(est.isEstimate, true);
  assert.equal(est.value, 1500); // (1200+1800+1500)/3
  // with no history, falls back to the usual amount
  assert.equal(incomeForMonth(wife, '2026-12', {}).value, 1500);
  // the estimate for a month only uses months before it
  assert.equal(incomeForMonth(wife, '2026-10', { '2026-09': { income: { w: 1000 } }, '2026-11': { income: { w: 3000 } } }).value, 1000);
});

test('variableIncomeStats', () => {
  assert.deepEqual(variableIncomeStats('w', months), { count: 3, avg: 1500, low: 1200, high: 1800 });
  assert.equal(variableIncomeStats('x', months).avg, null);
});

test('monthSummary totals, bill overrides, loans and negative left over', () => {
  const bills = [{ id: 'rent', amount: 1600 }, { id: 'elec', amount: 180 }];
  const loans = [{ id: 't', payment: 465 }];
  const nov = monthSummary({ incomes: [me, wife], bills, loanPayments: loans, monthKey: '2026-11', months });
  assert.equal(nov.incomeTotal, 6000);
  assert.equal(nov.billsTotal, 1860);
  assert.equal(nov.loansTotal, 465);
  assert.equal(nov.leftOver, 3675);
  assert.equal(nov.estimated, false);
  const dec = monthSummary({ incomes: [me, wife], bills, loanPayments: loans, monthKey: '2026-12', months });
  assert.equal(dec.billsTotal, 1780);
  assert.equal(dec.estimated, true);
  const tight = monthSummary({ incomes: [me], bills: [{ id: 'r', amount: 5000 }], loanPayments: loans, monthKey: '2026-12', months: {} });
  assert.equal(tight.leftOver, -1265);
});

test('shiftMonthKey crosses years', () => {
  assert.equal(shiftMonthKey('2026-12', 1), '2027-01');
  assert.equal(shiftMonthKey('2026-01', -1), '2025-12');
});
