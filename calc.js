// Pure finance math. No DOM access, so it can be unit-tested in Node.

const MAX_MONTHS = 600;
const round2 = (n) => Math.round(n * 100) / 100;

/** Month-by-month amortization of one loan with a fixed payment (+ optional extra). */
export function amortize(balance, aprPct, payment, extra = 0) {
  const r = aprPct / 1200;
  let bal = balance;
  let totalInterest = 0;
  let months = 0;
  const schedule = [];
  if (bal <= 0) return { months: 0, totalInterest: 0, schedule, feasible: true };
  while (bal > 1 && months < MAX_MONTHS) {
    const interest = bal * r;
    const pay = Math.min(payment + extra, bal + interest);
    if (pay <= interest && months === 0) {
      return { months: Infinity, totalInterest: Infinity, schedule, feasible: false };
    }
    bal = bal + interest - pay;
    totalInterest += interest;
    months++;
    schedule.push({ month: months, interest, payment: pay, balance: Math.max(0, bal) });
  }
  const feasible = bal <= 1;
  return { months: feasible ? months : Infinity, totalInterest: round2(totalInterest), schedule, feasible };
}

/**
 * Simulate paying off several loans.
 * strategy: 'minimum' (no extra, no rollover), 'snowball' (smallest balance first),
 * 'avalanche' (highest APR first). Snowball/avalanche roll freed payments forward.
 */
export function simulateDebts(loans, extra = 0, strategy = 'avalanche') {
  const ls = loans
    .filter((l) => l.balance > 0)
    .map((l) => ({ ...l, bal: l.balance, paidOffMonth: null }));
  if (!ls.length) return { months: 0, totalInterest: 0, order: [], feasible: true };
  const rollover = strategy !== 'minimum';
  const budget = ls.reduce((s, l) => s + l.payment, 0) + (rollover ? extra : 0);
  let month = 0;
  let totalInterest = 0;
  while (ls.some((l) => l.bal > 1) && month < MAX_MONTHS) {
    month++;
    for (const l of ls) {
      if (l.bal <= 1) continue;
      const i = l.bal * (l.apr / 1200);
      l.bal += i;
      totalInterest += i;
    }
    let left = rollover ? budget : Infinity;
    // minimums
    for (const l of ls) {
      if (l.bal <= 1) continue;
      const pay = Math.min(l.payment, l.bal, left);
      l.bal -= pay;
      if (rollover) left -= pay;
    }
    // extra / rolled-over money to the target loan(s)
    if (rollover && left > 0) {
      const active = ls.filter((l) => l.bal > 1);
      active.sort(
        strategy === 'snowball'
          ? (a, b) => a.bal - b.bal || b.apr - a.apr
          : (a, b) => b.apr - a.apr || a.bal - b.bal,
      );
      for (const l of active) {
        if (left <= 0) break;
        const pay = Math.min(left, l.bal);
        l.bal -= pay;
        left -= pay;
      }
    }
    for (const l of ls) {
      if (l.bal <= 1 && l.paidOffMonth === null) {
        l.bal = 0;
        l.paidOffMonth = month;
      }
    }
    if (month === 1 && ls.every((l) => l.bal >= l.balance)) {
      return { months: Infinity, totalInterest: Infinity, order: [], feasible: false };
    }
  }
  const feasible = ls.every((l) => l.paidOffMonth !== null);
  const order = ls
    .filter((l) => l.paidOffMonth !== null)
    .sort((a, b) => a.paidOffMonth - b.paidOffMonth)
    .map((l) => ({ id: l.id, name: l.name, month: l.paidOffMonth }));
  return { months: feasible ? month : Infinity, totalInterest: round2(totalInterest), order, feasible };
}

/**
 * Pay a loan off in full now vs keep making payments.
 * Returns the numbers a person needs to decide.
 */
export function payoffVsKeep({
  balance,
  apr,
  payment,
  insFull = 0,
  insLiability = 0,
  cash = 0,
  monthlyExpenses = 0,
  efMonths = 3,
  savingsApy = 4,
  collateral = null,
}) {
  const keep = amortize(balance, apr, payment);
  const firstYearInterest = keep.schedule.slice(0, 12).reduce((s, m) => s + m.interest, 0);
  const insSavingsMonthly = Math.max(0, insFull - insLiability);
  const freedMonthly = payment + insSavingsMonthly;
  const yearlyBenefit = firstYearInterest + insSavingsMonthly * 12;
  const effectiveReturnPct = balance > 0 ? (yearlyBenefit / balance) * 100 : 0;
  const lostSavingsInterestYr = balance * (savingsApy / 100);
  const netYearlyGain = yearlyBenefit - lostSavingsInterestYr;
  const monthsLeft = keep.months;
  const lifetimeSavings = keep.feasible
    ? keep.totalInterest + insSavingsMonthly * monthsLeft
    : Infinity;
  const efTarget = monthlyExpenses * efMonths;
  const cashAfter = cash - balance;
  const efShortfall = Math.max(0, efTarget - cashAfter);
  const monthsToRebuild = efShortfall > 0 && freedMonthly > 0 ? Math.ceil(efShortfall / freedMonthly) : 0;
  const spareCash = Math.max(0, cash - efTarget);
  const partial =
    spareCash > 0 && spareCash < balance
      ? (() => {
          const after = amortize(balance - spareCash, apr, payment);
          return {
            lumpSum: spareCash,
            monthsLeft: after.months,
            interestSaved: round2(keep.totalInterest - after.totalInterest),
            monthsSooner: keep.months - after.months,
          };
        })()
      : null;
  const underwater = collateral != null && collateral > 0 ? round2(balance - collateral) : null;

  let verdict;
  let tone;
  if (cashAfter < 0) {
    verdict = partial
      ? 'Not enough cash to pay it off in full. A lump-sum payment of your spare cash still saves interest and time.'
      : 'Not enough cash to pay it off in full while keeping your emergency fund.';
    tone = 'warning';
  } else if (efShortfall > 0) {
    verdict = `Paying it off would leave your emergency fund short. With the freed-up cash flow you'd rebuild it in about ${monthsToRebuild} month${monthsToRebuild === 1 ? '' : 's'}. Consider a big partial payment now and the rest later.`;
    tone = 'warning';
  } else if (effectiveReturnPct > savingsApy) {
    verdict = `Paying it off looks good: you get an effective ${effectiveReturnPct.toFixed(1)}% guaranteed return vs ${savingsApy}% in savings, and your emergency fund stays intact.`;
    tone = 'good';
  } else {
    verdict = `Keeping the cash earns about as much as paying it off (${effectiveReturnPct.toFixed(1)}% vs ${savingsApy}%). Paying off is still fine if you value the lower monthly bills.`;
    tone = 'neutral';
  }

  return {
    monthsLeft,
    remainingInterest: keep.totalInterest,
    firstYearInterest: round2(firstYearInterest),
    insSavingsMonthly: round2(insSavingsMonthly),
    freedMonthly: round2(freedMonthly),
    yearlyBenefit: round2(yearlyBenefit),
    effectiveReturnPct: round2(effectiveReturnPct),
    lostSavingsInterestYr: round2(lostSavingsInterestYr),
    netYearlyGain: round2(netYearlyGain),
    lifetimeSavings: lifetimeSavings === Infinity ? Infinity : round2(lifetimeSavings),
    efTarget: round2(efTarget),
    cashAfter: round2(cashAfter),
    efShortfall: round2(efShortfall),
    monthsToRebuild,
    partial,
    underwater,
    verdict,
    tone,
  };
}

/**
 * Project when a series will reach a target, using a linear fit over the last points.
 * points: [{t: ms timestamp, v: value}] sorted by time.
 */
export function projectTarget(points, target, lookback = 6) {
  if (!points.length) return { status: 'nodata' };
  const pts = points.slice(-lookback);
  const last = pts[pts.length - 1];
  const dir = Math.sign(target - last.v);
  if (dir === 0 || (dir > 0 && last.v >= target) || (dir < 0 && last.v <= target)) {
    return { status: 'done' };
  }
  if (pts.length < 2) return { status: 'needmore' };
  const n = pts.length;
  const mt = pts.reduce((s, p) => s + p.t, 0) / n;
  const mv = pts.reduce((s, p) => s + p.v, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    num += (p.t - mt) * (p.v - mv);
    den += (p.t - mt) ** 2;
  }
  const slopePerMs = den === 0 ? 0 : num / den;
  if (slopePerMs === 0 || Math.sign(slopePerMs) !== dir) return { status: 'offtrack', slopePerMonth: slopePerMs * 2629800000 };
  const msNeeded = (target - last.v) / slopePerMs;
  return { status: 'ontrack', date: new Date(last.t + msNeeded), slopePerMonth: slopePerMs * 2629800000 };
}

export function addMonths(date, n) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + n);
  return d;
}
