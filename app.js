import * as store from './storage.js';
import {
  amortize, simulateDebts, payoffVsKeep, projectTarget, addMonths,
  monthSummary, variableIncomeStats, incomeForMonth, monthKeyOf, shiftMonthKey,
} from './calc.js';
import { lineChart } from './charts.js';

// ---------------------------------------------------------------- constants

const TYPES = {
  bank: { label: 'Checking & savings', short: 'Bank', kind: 'asset', color: 'var(--series-1)' },
  k401: { label: '401(k)', short: '401(k)', kind: 'asset', color: 'var(--series-2)' },
  stocks: { label: 'Stocks & investments', short: 'Stocks', kind: 'asset', color: 'var(--series-3)' },
  cash: { label: 'Cash', short: 'Cash', kind: 'asset', color: 'var(--series-4)' },
  loan: { label: 'Loan', short: 'Debts', kind: 'debt', color: 'var(--series-5)' },
};
const TYPE_ORDER = ['bank', 'cash', 'k401', 'stocks', 'loan'];
const DAY = 86400000;

// ---------------------------------------------------------------- state

const app = document.getElementById('app');
const nav = document.getElementById('nav');
const dialog = document.getElementById('dialog');
let data = null;
let route = 'dashboard';
let editingCheckinId = null;
let hiddenAt = null;
let catTable = false;
let setupDraft = null;

// ---------------------------------------------------------------- helpers

const uid = () => Math.random().toString(36).slice(2, 10);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });
const money = (v, cents = false) => (v == null || !isFinite(v) ? '—' : (cents ? usd2 : usd0).format(v));
const signed = (v) => (v > 0 ? '+' : v < 0 ? '−' : '±') + money(Math.abs(v));
const num = (s) => {
  const n = parseFloat(String(s ?? '').replace(/[$,\s]/g, ''));
  return isFinite(n) ? n : 0;
};
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const parseDate = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const fmtDate = (d, opts = { month: 'short', day: 'numeric', year: 'numeric' }) =>
  (typeof d === 'string' ? parseDate(d) : d).toLocaleDateString(undefined, opts);
const fmtMonth = (d) => d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
const monthsText = (n) => {
  if (!isFinite(n)) return 'never';
  const y = Math.floor(n / 12);
  const m = n % 12;
  return [y && `${y} yr`, m && `${m} mo`].filter(Boolean).join(' ') || '0 mo';
};
const moneyInput = (name, value, extra = '') =>
  `<input name="${name}" inputmode="decimal" autocomplete="off" value="${value === '' || value == null ? '' : esc(value)}" ${extra}>`;

function personName(owner) {
  if (owner === 'me') return data.settings.names.me || 'Me';
  if (owner === 'wife') return data.settings.names.wife || 'Wife';
  return 'Joint';
}

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2200);
}

let persistTimer = null;
async function persist() {
  clearTimeout(persistTimer);
  persistTimer = null;
  if (!store.isUnlocked() || !data) return;
  await store.save(data);
}
/** Save shortly after typing stops. lockApp() flushes anything still pending. */
function persistSoon(ms = 500) {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persist, ms);
}

// ---------------------------------------------------------------- data model

function newData(names) {
  return {
    version: 1,
    settings: {
      names,
      monthlyExpenses: 0,
      efMonths: 3,
      savingsApy: 4,
      autoLockMin: 2,
      lastBackup: null,
    },
    accounts: [],
    incomes: [],
    bills: [],
    months: {},
    checkins: [],
    goals: [],
    milestones: [],
  };
}

const sortedCheckins = () => [...data.checkins].sort((a, b) => a.date.localeCompare(b.date) || a.created - b.created);
const latestCheckin = () => sortedCheckins().at(-1) || null;
const activeAccounts = () => data.accounts.filter((a) => !a.archived);
const loans = () => activeAccounts().filter((a) => a.type === 'loan');

/** Value of an account at a check-in: its recorded value, else the last value before it, else 0. */
function valueAt(checkins, idx, accId) {
  for (let i = idx; i >= 0; i--) {
    const v = checkins[i].balances[accId];
    if (v != null) return v;
  }
  return 0;
}

function totalsAt(checkins, idx) {
  const t = { bank: 0, cash: 0, k401: 0, k401me: 0, k401wife: 0, k401joint: 0, stocks: 0, loan: 0 };
  if (idx < 0) return { ...t, assets: 0, net: 0 };
  for (const a of data.accounts) {
    const v = valueAt(checkins, idx, a.id);
    t[a.type] += v;
    if (a.type === 'k401') t[`k401${a.owner || 'joint'}`] += v;
  }
  t.assets = t.bank + t.cash + t.k401 + t.stocks;
  t.net = t.assets - t.loan;
  return t;
}

function currentBalances() {
  const cs = sortedCheckins();
  const out = {};
  for (const a of data.accounts) out[a.id] = cs.length ? valueAt(cs, cs.length - 1, a.id) : 0;
  return out;
}

function loanList() {
  const bal = currentBalances();
  return loans()
    .map((a) => ({
      id: a.id,
      name: a.name,
      balance: bal[a.id],
      apr: a.loan?.apr || 0,
      payment: a.loan?.payment || 0,
      acc: a,
    }))
    .filter((l) => l.balance > 0);
}


// ---------------------------------------------------------------- budget helpers

/** Loans with a balance as of the end of a month (latest check-in on or before then), with their payment. */
function loanPaymentsFor(monthKey) {
  const cs = sortedCheckins();
  const end = `${monthKey}-31`;
  let idx = -1;
  for (let i = 0; i < cs.length; i++) if (cs[i].date <= end) idx = i;
  if (idx < 0) idx = cs.length - 1;
  return data.accounts
    .filter((a) => a.type === 'loan' && a.loan?.payment > 0)
    .filter((a) => (idx >= 0 ? valueAt(cs, idx, a.id) : 0) > 0)
    .map((a) => ({ id: a.id, name: a.name, payment: a.loan.payment }));
}

function budgetFor(monthKey, months = data.months) {
  return monthSummary({ incomes: data.incomes, bills: data.bills, loanPayments: loanPaymentsFor(monthKey), monthKey, months });
}

/** Typical monthly spending: usual bills + current loan payments (falls back to the old single number). */
function monthlyOutflow() {
  const bills = data.bills.reduce((t, b) => t + (b.amount || 0), 0);
  const loansPay = loanList().reduce((t, l) => t + (l.payment || 0), 0);
  if (!data.bills.length && !(data.settings.monthlyExpenses > 0)) return loansPay;
  return data.bills.length ? bills + loansPay : data.settings.monthlyExpenses;
}

const monthName = (key, long = true) => {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, long ? { month: 'long', year: 'numeric' } : { month: 'short', year: '2-digit' });
};
const ordinal = (n) => n + (['th', 'st', 'nd', 'rd'][((n % 100) - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th');

function goalSeries(goal) {
  const cs = sortedCheckins();
  return cs.map((c, i) => ({ t: parseDate(c.date).getTime(), v: goalValue(goal, cs, i) }));
}
function goalValue(goal, cs, i) {
  if (goal.kind === 'networth') return totalsAt(cs, i).net;
  if (goal.kind === 'payoff') return valueAt(cs, i, goal.accountIds[0]);
  return goal.accountIds.reduce((s, id) => s + valueAt(cs, i, id), 0);
}

// ---------------------------------------------------------------- routing

const TABS = [
  ['dashboard', 'Home', '<path d="M4 11 12 4l8 7v9h-5v-6H9v6H4z"/>'],
  ['checkin', 'Check-in', '<path d="M5 12l4 4 10-10" stroke-width="2.4"/>'],
  ['budget', 'Budget', '<path d="M4 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a1 1 0 0 1-1-1V7z"/><path d="M4 7l11-3v3"/><circle cx="16" cy="13.5" r="1.3" fill="currentColor"/>'],
  ['debts', 'Debts', '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M3 10h18"/>'],
  ['goals', 'Goals', '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1" fill="currentColor"/>'],
  ['settings', 'Settings', '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>'],
];

function renderNav() {
  nav.innerHTML = TABS.map(
    ([id, label, icon]) => `<button data-route="${id}" class="${route === id ? 'active' : ''}" aria-label="${label}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>
      <span>${label}</span></button>`,
  ).join('');
  nav.hidden = false;
}

function go(r) {
  route = r;
  if (r !== 'checkin') editingCheckinId = null;
  render();
  window.scrollTo(0, 0);
}

function render() {
  if (!store.isUnlocked()) return;
  renderNav();
  const views = { dashboard: viewDashboard, checkin: viewCheckin, budget: viewBudget, debts: viewDebts, goals: viewGoals, settings: viewSettings };
  const v = views[route]();
  app.innerHTML = v.html;
  v.after?.();
}

// ---------------------------------------------------------------- lock & setup

async function boot() {
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  if (await store.isSetUp()) showLock();
  else showSetup();
}

async function showLock(msg = '') {
  nav.hidden = true;
  const bio = (await store.bioEnabled()) && (await store.bioSupported());
  app.innerHTML = `
  <section class="lock">
    <div class="lock-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg></div>
    <h1>Household Finance</h1>
    <form id="lockForm" class="stack">
      <input name="pin" type="password" inputmode="numeric" autocomplete="current-password" placeholder="PIN" class="pin" aria-label="PIN" autofocus>
      <p class="error" role="alert">${esc(msg)}</p>
      <button class="btn primary">Unlock</button>
      ${bio ? '<button type="button" class="btn" id="bioBtn">Use fingerprint</button>' : ''}
    </form>
  </section>`;
  const form = document.getElementById('lockForm');
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      data = await store.unlock(form.pin.value);
      migrate();
      go('dashboard');
    } catch {
      showLock('Wrong PIN. Try again.');
    }
  };
  const bioUnlock = async () => {
    try {
      data = await store.unlockBio();
      migrate();
      go('dashboard');
    } catch {
      /* user cancelled; PIN still available */
    }
  };
  if (bio) {
    document.getElementById('bioBtn').onclick = bioUnlock;
    if (!msg) bioUnlock();
  }
}

function migrate() {
  data.milestones ||= [];
  data.goals ||= [];
  data.settings.autoLockMin ??= 2;
  data.months ||= {};
  data.bills ||= [];
  if (!data.incomes) {
    data.incomes = [
      { id: uid(), name: `${data.settings.names.me}'s paycheck`, owner: 'me', kind: 'fixed', amount: 0 },
      { id: uid(), name: `${data.settings.names.wife}'s substitute teaching`, owner: 'wife', kind: 'variable', amount: 0 },
    ];
    if (!data.bills.length && data.settings.monthlyExpenses > 0) {
      // Old single "monthly expenses" number included loan payments; keep the rest as one bill.
      const loanPay = data.accounts.filter((a) => a.type === 'loan' && !a.archived).reduce((t, a) => t + (a.loan?.payment || 0), 0);
      const rest = Math.max(0, data.settings.monthlyExpenses - loanPay);
      if (rest > 0) data.bills.push({ id: uid(), name: 'Monthly spending (estimate)', amount: rest, dueDay: null });
    }
  }
}

function showSetup(step = 1) {
  nav.hidden = true;
  if (step === 1) {
    app.innerHTML = `
    <section class="setup">
      <h1>Welcome</h1>
      <p class="muted">Track your household's money in one place. Everything stays encrypted on this phone. Nothing is connected to your bank.</p>
      <form id="s1" class="card stack">
        <label>Your name <input name="me" value="${esc(setupDraft?.names?.me || '')}" placeholder="Me" autocomplete="off"></label>
        <label>Your wife's name <input name="wife" value="${esc(setupDraft?.names?.wife || '')}" placeholder="Wife" autocomplete="off"></label>
        <label>Choose a PIN (4–12 digits)
          <input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,12}" required autocomplete="new-password"></label>
        <label>Confirm PIN <input name="pin2" type="password" inputmode="numeric" required autocomplete="new-password"></label>
        <p class="error" role="alert"></p>
        <button class="btn primary">Next</button>
      </form>
      <button class="link" id="restore">Restoring from a backup file?</button>
    </section>`;
    const f = document.getElementById('s1');
    f.onsubmit = (e) => {
      e.preventDefault();
      if (f.pin.value !== f.pin2.value) return (f.querySelector('.error').textContent = "PINs don't match.");
      if (!/^\d{4,12}$/.test(f.pin.value)) return (f.querySelector('.error').textContent = 'Use 4–12 digits.');
      setupDraft = { pin: f.pin.value, names: { me: f.me.value.trim() || 'Me', wife: f.wife.value.trim() || 'Wife' } };
      showSetup(2);
    };
    document.getElementById('restore').onclick = () => importBackupFlow(true);
    return;
  }

  const { me, wife } = setupDraft.names;
  const rows = [
    ['bank', 'Checking & savings', 'joint'],
    ['cash', 'Cash', 'joint'],
    ['k401', `${me}'s 401(k)`, 'me'],
    ['k401', `${wife}'s 401(k)`, 'wife'],
    ['stocks', 'Stocks & investments', 'joint'],
  ];
  app.innerHTML = `
  <section class="setup">
    <h1>Starting numbers</h1>
    <p class="muted">Enter what you have today. You can rename, add or remove accounts later in Settings.</p>
    <form id="s2" class="stack">
      <div class="card stack">
        <h2>Accounts</h2>
        ${rows
          .map(
            ([type, name, owner], i) => `
          <div class="row-field" data-row="${i}" data-type="${type}" data-owner="${owner}">
            <input class="name" value="${esc(name)}" aria-label="Account name">
            ${moneyInput(`bal${i}`, '', 'placeholder="$0" aria-label="Balance"')}
          </div>`,
          )
          .join('')}
      </div>
      <div class="card stack">
        <h2>Loans</h2>
        <div id="loanRows">${setupLoanRow(0, 'Truck loan')}</div>
        <button type="button" class="btn" id="addLoan">+ Add another loan</button>
      </div>
      <div class="card stack">
        <h2>Monthly take-home pay</h2>
        <p class="muted small">What lands in your bank account each month, after taxes and deductions.</p>
        <label class="row-field"><span>${esc(me)}'s paycheck</span>${moneyInput('incMe', '', 'placeholder="$0"')}</label>
        <label class="row-field"><span>${esc(wife)}'s substitute teaching <span class="muted small">(a typical month)</span></span>${moneyInput('incWife', '', 'placeholder="$0"')}</label>
        <p class="muted small">${esc(wife)}'s pay changes month to month. You'll enter the real amount each month on the Budget tab.</p>
      </div>
      <div class="card stack">
        <h2>Monthly bills</h2>
        <p class="muted small">Fill in what applies and leave the rest blank. Don't include loan payments; they're counted from your loans above.</p>
        <div id="billRows">${SETUP_BILLS.map((b) => setupBillRow(b)).join('')}</div>
        <button type="button" class="btn" id="addBill">+ Add another bill</button>
      </div>
      <p class="error" role="alert"></p>
      <button class="btn primary">Create my tracker</button>
      <button type="button" class="link" id="back">Back</button>
    </form>
  </section>`;
  let n = 1;
  document.getElementById('addLoan').onclick = () =>
    document.getElementById('loanRows').insertAdjacentHTML('beforeend', setupLoanRow(n++, ''));
  document.getElementById('back').onclick = () => showSetup(1);
  document.getElementById('addBill').onclick = () =>
    document.getElementById('billRows').insertAdjacentHTML('beforeend', setupBillRow(''));
  const f = document.getElementById('s2');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const btn = f.querySelector('.btn.primary');
    btn.disabled = true;
    btn.textContent = 'Encrypting…';
    data = newData(setupDraft.names);
    data.incomes = [
      { id: uid(), name: `${setupDraft.names.me}'s paycheck`, owner: 'me', kind: 'fixed', amount: num(f.incMe.value) },
      { id: uid(), name: `${setupDraft.names.wife}'s substitute teaching`, owner: 'wife', kind: 'variable', amount: num(f.incWife.value) },
    ];
    f.querySelectorAll('.bill-setup').forEach((r) => {
      const name = r.querySelector('.name').value.trim();
      const amount = num(r.querySelector('[name=billAmt]').value);
      if (amount > 0) data.bills.push({ id: uid(), name: name || 'Bill', amount, dueDay: null });
    });
    const balances = {};
    f.querySelectorAll('[data-row]').forEach((r) => {
      const acc = { id: uid(), name: r.querySelector('.name').value.trim() || TYPES[r.dataset.type].label, type: r.dataset.type, owner: r.dataset.owner };
      data.accounts.push(acc);
      balances[acc.id] = num(f[`bal${r.dataset.row}`].value);
    });
    f.querySelectorAll('.loan-setup').forEach((r) => {
      const q = (s) => r.querySelector(`[name="${s}"]`).value;
      if (!q('lname').trim() && !num(q('lbal'))) return;
      const acc = {
        id: uid(),
        name: q('lname').trim() || 'Loan',
        type: 'loan',
        owner: 'joint',
        loan: { apr: num(q('lapr')), payment: num(q('lpay')), original: num(q('lbal')), collateral: num(q('lval')) || null, insFull: 0, insLiability: 0 },
      };
      data.accounts.push(acc);
      balances[acc.id] = num(q('lbal'));
    });
    data.checkins.push({ id: uid(), date: todayStr(), created: Date.now(), balances, note: 'Starting point' });
    await store.createVault(setupDraft.pin, data);
    setupDraft = null;
    go('dashboard');
    toast('All set. Your data is encrypted on this phone.');
  };
}

const SETUP_BILLS = ['Rent / mortgage', 'Electric', 'Water & trash', 'Internet', 'Phones', 'Car insurance', 'Groceries', 'Gas', 'Subscriptions'];
function setupBillRow(name) {
  return `<div class="row-field bill-setup">
    <input class="name" value="${esc(name)}" placeholder="Bill name" aria-label="Bill name">
    ${moneyInput('billAmt', '', 'placeholder="$0" aria-label="Amount"')}
  </div>`;
}

function setupLoanRow(i, name) {
  return `<div class="loan-setup stack-sm">
    <input name="lname" value="${esc(name)}" placeholder="Loan name" aria-label="Loan name">
    <div class="grid2">
      <label class="small">Balance owed ${moneyInput('lbal', '', 'placeholder="$0"')}</label>
      <label class="small">Interest rate (APR %) <input name="lapr" inputmode="decimal" placeholder="e.g. 7.9"></label>
      <label class="small">Monthly payment ${moneyInput('lpay', '', 'placeholder="$0"')}</label>
      <label class="small">Vehicle/asset value ${moneyInput('lval', '', 'placeholder="optional"')}</label>
    </div>
  </div>`;
}

// ---------------------------------------------------------------- dashboard

function viewDashboard() {
  const cs = sortedCheckins();
  const n = cs.length;
  const cur = totalsAt(cs, n - 1);
  const prev = n > 1 ? totalsAt(cs, n - 2) : null;
  const last = cs.at(-1);
  const s = data.settings;
  const daysSince = last ? Math.floor((Date.now() - parseDate(last.date).getTime()) / DAY) : null;

  const delta = (k, invert = false) => {
    if (!prev) return '';
    const d = cur[k] - prev[k];
    if (Math.abs(d) < 0.5) return '<span class="delta flat">no change</span>';
    const good = invert ? d < 0 : d > 0;
    return `<span class="delta ${good ? 'up' : 'down'}">${d > 0 ? '▲' : '▼'} ${signed(d)}</span>`;
  };

  const ls = loanList();
  const debtSim = ls.length ? simulateDebts(ls, 0, 'minimum') : null;
  const outflow = monthlyOutflow();
  const efMonths = outflow > 0 ? (cur.bank + cur.cash) / outflow : null;
  const nowKey = monthKeyOf(new Date());
  const B = budgetFor(nowKey);
  const months = n > 1 ? (parseDate(last.date) - parseDate(cs[0].date)) / (DAY * 30.44) : 0;
  const pace = months >= 0.9 ? (cur.net - totalsAt(cs, 0).net) / months : null;

  const nudges = [];
  if (daysSince != null && daysSince >= 14)
    nudges.push(`<button class="nudge" data-route="checkin">It's been ${daysSince} days since your last check-in. <b>Update numbers →</b></button>`);
  if (!s.lastBackup || Date.now() - s.lastBackup > 30 * DAY)
    nudges.push(`<button class="nudge" data-route="settings">${s.lastBackup ? 'Your last backup was over a month ago.' : "You haven't made a backup yet."} <b>Back up now →</b></button>`);

  const card = (label, value, d, sub = '', type) => `
    <div class="stat card">
      <div class="stat-label"><i class="swatch" style="background:${TYPES[type].color}"></i>${label}</div>
      <div class="stat-value">${money(value)}</div>
      ${d}${sub ? `<div class="stat-sub">${sub}</div>` : ''}
    </div>`;

  const k401Sub = [
    cur.k401me ? `${esc(s.names.me)} ${money(cur.k401me)}` : '',
    cur.k401wife ? `${esc(s.names.wife)} ${money(cur.k401wife)}` : '',
    cur.k401joint ? `Other ${money(cur.k401joint)}` : '',
  ].filter(Boolean).join(' · ');

  const goalsHtml = data.goals.slice(0, 3).map(goalRow).join('');

  return {
    html: `
    <header class="page-head"><h1>Household</h1><span class="muted small">${last ? `As of ${fmtDate(last.date)}` : ''}</span></header>
    ${nudges.join('')}
    <section class="hero card">
      <div class="muted">Net worth</div>
      <div class="hero-value">${money(cur.net)}</div>
      ${prev ? delta('net') + '<span class="muted small"> since last check-in</span>' : '<span class="muted small">Your starting point</span>'}
      <div class="hero-split">
        <div><span class="muted small">Assets</span><b>${money(cur.assets)}</b></div>
        <div><span class="muted small">Debts</span><b>${money(cur.loan)}</b></div>
      </div>
    </section>

    <section class="stats">
      ${card('Checking & savings', cur.bank, delta('bank'), '', 'bank')}
      ${card('Cash', cur.cash, delta('cash'), '', 'cash')}
      ${card('401(k) total', cur.k401, delta('k401'), k401Sub, 'k401')}
      ${card('Stocks', cur.stocks, delta('stocks'), '', 'stocks')}
      ${card('Loans owed', cur.loan, delta('loan', true), ls.length ? `${ls.length} loan${ls.length > 1 ? 's' : ''}` : 'Debt-free', 'loan')}
    </section>

    <button class="card month-card" data-route="budget">
      <div class="row-between"><span class="muted">${monthName(nowKey, true).split(' ')[0]} budget${B.estimated ? ' <span class="tag">Estimated</span>' : ''}</span><span class="link small">Budget →</span></div>
      <div class="month-grid">
        <div><span class="muted small">Income</span><b>${money(B.incomeTotal)}</b></div>
        <div><span class="muted small">Spending</span><b>${money(B.spending)}</b></div>
        <div><span class="muted small">Left over</span><b class="${B.leftOver < 0 ? 'bad' : 'ok'}">${money(B.leftOver)}</b></div>
      </div>
    </button>

    <section class="kpis card">
      <div><span class="muted small">Emergency fund</span><b>${efMonths == null ? '<button class="link small" data-route="budget">Add bills</button>' : `${efMonths.toFixed(1)} months`}</b>
        ${efMonths != null ? `<span class="small ${efMonths >= s.efMonths ? 'ok' : 'warn'}">${efMonths >= s.efMonths ? '✓ at goal' : `goal ${s.efMonths} mo`}</span>` : ''}</div>
      <div><span class="muted small">Debt-free</span><b>${debtSim ? (debtSim.feasible ? fmtMonth(addMonths(new Date(), debtSim.months)) : 'Check payments') : '✓ Now'}</b>
        ${debtSim?.feasible ? `<span class="small muted">at current payments</span>` : ''}</div>
      <div><span class="muted small">Net worth pace</span><b>${pace == null ? '—' : signed(pace) + '/mo'}</b>
        <span class="small muted">${pace == null ? 'needs a month of history' : 'average so far'}</span></div>
    </section>

    <section class="card">
      <h2>Net worth over time</h2>
      <div id="nwChart"></div>
    </section>

    <section class="card">
      <div class="row-between"><h2>By category</h2>
        <button class="link small" id="catToggle">${catTable ? 'Show chart' : 'Show table'}</button></div>
      <div id="catChart"></div>
    </section>

    ${data.goals.length ? `<section class="card"><div class="row-between"><h2>Goals</h2><button class="link small" data-route="goals">All goals →</button></div>${goalsHtml}</section>` : ''}
    `,
    after() {
      const dates = cs.map((c) => parseDate(c.date));
      const tots = cs.map((_, i) => totalsAt(cs, i));
      lineChart(document.getElementById('nwChart'), {
        dates,
        series: [{ name: 'Net worth', color: 'var(--series-1)', values: tots.map((t) => t.net) }],
        format: (v) => money(v),
      });
      const types = TYPE_ORDER.filter((t) => data.accounts.some((a) => a.type === t));
      const host = document.getElementById('catChart');
      if (catTable) {
        host.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Date</th>${types.map((t) => `<th>${TYPES[t].short}</th>`).join('')}<th>Net</th></tr></thead><tbody>
          ${cs.map((c, i) => `<tr><td>${fmtDate(c.date, { month: 'short', day: 'numeric', year: '2-digit' })}</td>${types.map((t) => `<td>${money(tots[i][t])}</td>`).join('')}<td><b>${money(tots[i].net)}</b></td></tr>`).reverse().join('')}
          </tbody></table></div>`;
      } else {
        lineChart(host, {
          dates,
          series: types.map((t) => ({ name: TYPES[t].short, color: TYPES[t].color, values: tots.map((x) => x[t]) })),
          format: (v) => money(v),
          height: 220,
        });
      }
      document.getElementById('catToggle').onclick = () => {
        catTable = !catTable;
        render();
      };
    },
  };
}

// ---------------------------------------------------------------- check-in

function viewCheckin() {
  const cs = sortedCheckins();
  const editing = editingCheckinId ? data.checkins.find((c) => c.id === editingCheckinId) : null;
  const base = currentBalances();
  const vals = editing ? { ...base, ...editing.balances } : base;
  const accs = editing ? data.accounts.filter((a) => !a.archived || a.id in editing.balances) : activeAccounts();

  const groups = TYPE_ORDER.map((t) => [t, accs.filter((a) => a.type === t)]).filter(([, a]) => a.length);
  const history = cs
    .map((c, i) => ({ c, t: totalsAt(cs, i), prev: i ? totalsAt(cs, i - 1) : null }))
    .reverse();

  return {
    html: `
    <header class="page-head"><h1>${editing ? 'Edit check-in' : 'New check-in'}</h1></header>
    <p class="muted small">${editing ? 'Fix any numbers and save.' : "Pre-filled with last time's numbers. Change only what moved."}</p>
    <form id="ci" class="stack">
      <div class="card stack">
        <label>Date <input type="date" name="date" value="${editing ? editing.date : todayStr()}" max="${todayStr()}" required></label>
      </div>
      ${groups
        .map(
          ([t, list]) => `
        <div class="card stack">
          <h2><i class="swatch" style="background:${TYPES[t].color}"></i>${t === 'loan' ? 'Loans (amount still owed)' : TYPES[t].label}</h2>
          ${list
            .map(
              (a) => `<label class="row-field">
                <span>${esc(a.name)}${a.type === 'k401' ? ` <span class="muted small">· ${esc(personName(a.owner))}</span>` : ''}</span>
                ${moneyInput(`a_${a.id}`, Math.round(vals[a.id] * 100) / 100 || (vals[a.id] === 0 ? '0' : ''), `data-prev="${base[a.id] || 0}"`)}
              </label>`,
            )
            .join('')}
        </div>`,
        )
        .join('')}
      <div class="card stack">
        <label>Note (optional) <textarea name="note" rows="2" placeholder="e.g. bonus month, truck repair $1,200">${esc(editing?.note || '')}</textarea></label>
      </div>
      <button class="btn primary">${editing ? 'Save changes' : 'Save check-in'}</button>
      ${editing ? '<button type="button" class="btn" id="cancelEdit">Cancel</button>' : ''}
    </form>

    <section class="card">
      <h2>History</h2>
      ${history.length ? '' : '<p class="muted">No check-ins yet.</p>'}
      <ul class="history">
        ${history
          .map(
            ({ c, t, prev }) => `<li>
              <div><b>${fmtDate(c.date)}</b>${c.note ? `<div class="muted small">${esc(c.note)}</div>` : ''}</div>
              <div class="right"><div>${money(t.net)}</div>${prev ? `<div class="small ${Math.abs(t.net - prev.net) < 0.5 ? 'muted' : t.net > prev.net ? 'ok' : 'bad'}">${signed(t.net - prev.net)}</div>` : ''}</div>
              <div class="actions">
                <button class="icon-btn" data-edit="${c.id}" aria-label="Edit check-in">✎</button>
                <button class="icon-btn" data-del="${c.id}" aria-label="Delete check-in">🗑</button>
              </div>
            </li>`,
          )
          .join('')}
      </ul>
    </section>`,
    after() {
      const f = document.getElementById('ci');
      f.querySelectorAll('input[inputmode="decimal"]').forEach((i) => i.addEventListener('focus', () => i.select()));
      f.onsubmit = async (e) => {
        e.preventDefault();
        const balances = {};
        for (const a of accs) balances[a.id] = num(f[`a_${a.id}`].value);
        if (editing) {
          Object.assign(editing, { date: f.date.value, balances, note: f.note.value.trim() });
        } else {
          var newId = uid();
          data.checkins.push({ id: newId, date: f.date.value, created: Date.now(), balances, note: f.note.value.trim() });
        }
        await persist();
        if (editing) {
          editingCheckinId = null;
          toast('Check-in updated');
          return render();
        }
        showCheckinSummary(newId);
      };
      document.getElementById('cancelEdit')?.addEventListener('click', () => {
        editingCheckinId = null;
        render();
      });
      app.querySelectorAll('[data-edit]').forEach((b) =>
        b.addEventListener('click', () => {
          editingCheckinId = b.dataset.edit;
          render();
          window.scrollTo(0, 0);
        }),
      );
      app.querySelectorAll('[data-del]').forEach((b) =>
        b.addEventListener('click', async () => {
          const c = data.checkins.find((x) => x.id === b.dataset.del);
          if (data.checkins.length === 1) return toast("You can't delete your only check-in");
          if (!(await confirmBox(`Delete the check-in from ${fmtDate(c.date)}?`))) return;
          data.checkins = data.checkins.filter((x) => x !== c);
          await persist();
          render();
        }),
      );
    },
  };
}

function showCheckinSummary(checkinId) {
  // Compare the new check-in with the one right before it in time (it may be backdated).
  const cs = sortedCheckins();
  const idx = cs.findIndex((c) => c.id === checkinId);
  const after = totalsAt(cs, idx);
  const before = idx > 0 ? totalsAt(cs, idx - 1) : null;
  const balAt = (i) => Object.fromEntries(data.accounts.map((a) => [a.id, i >= 0 ? valueAt(cs, i, a.id) : 0]));
  const afterBal = balAt(idx);
  const beforeBal = balAt(idx - 1);
  const rows = TYPE_ORDER.filter((t) => data.accounts.some((a) => a.type === t))
    .map((t) => {
      const d = before ? after[t] - before[t] : 0;
      const good = t === 'loan' ? d < 0 : d > 0;
      return `<tr><td><i class="swatch" style="background:${TYPES[t].color}"></i>${TYPES[t].short}</td><td>${money(after[t])}</td>
        <td class="${Math.abs(d) < 0.5 ? 'muted' : good ? 'ok' : 'bad'}">${Math.abs(d) < 0.5 ? '—' : signed(d)}</td></tr>`;
    })
    .join('');

  // Milestones
  const wins = [];
  for (const a of data.accounts.filter((x) => x.type === 'loan')) {
    const key = `paid:${a.id}`;
    if (beforeBal[a.id] > 0 && afterBal[a.id] <= 0 && !data.milestones.includes(key)) {
      wins.push(`${esc(a.name)} is paid off!`);
      data.milestones.push(key);
    }
  }
  const step = 25000;
  if (before && Math.floor(after.net / step) > Math.floor(before.net / step) && after.net > 0) {
    const mark = Math.floor(after.net / step) * step;
    const key = `nw:${mark}`;
    if (!data.milestones.includes(key)) {
      wins.push(`Net worth passed ${money(mark)}!`);
      data.milestones.push(key);
    }
  }
  for (const g of data.goals) {
    const key = `goal:${g.id}`;
    if (goalProgress(g).done && !data.milestones.includes(key)) {
      wins.push(`Goal reached: ${esc(g.name)}`);
      data.milestones.push(key);
    }
  }
  if (wins.length) persist();

  openDialog(`
    ${wins.length ? `<div class="celebrate">🎉<div>${wins.map((w) => `<b>${w}</b>`).join('<br>')}</div></div>` : ''}
    <h2>Check-in saved</h2>
    <div class="hero-value small-hero">${money(after.net)}</div>
    ${before ? `<p class="${Math.abs(after.net - before.net) < 0.5 ? 'muted' : after.net > before.net ? 'ok' : 'bad'}">${signed(after.net - before.net)} net worth since the previous check-in</p>` : ''}
    <table class="summary">${rows}</table>
    <div class="dialog-actions"><button class="btn primary" value="ok">Done</button></div>`).then(() => go('dashboard'));
}


// ---------------------------------------------------------------- budget

let budgetMonth = monthKeyOf(new Date());
let budgetTable = false;

function viewBudget() {
  const key = budgetMonth;
  const thisMonth = monthKeyOf(new Date());
  const loansNow = loanPaymentsFor(key);
  const S0 = budgetFor(key);
  const dueSoon =
    key === thisMonth
      ? data.bills.filter((b) => b.dueDay && b.dueDay >= new Date().getDate()).sort((a, b) => a.dueDay - b.dueDay).slice(0, 4)
      : [];

  const incomeRow = (r) => {
    const src = r.source;
    const st = src.kind === 'variable' ? variableIncomeStats(src.id, data.months, key) : null;
    const usual = incomeForMonth(src, key, Object.fromEntries(Object.entries(data.months).filter(([k]) => k !== key)));
    const hint = r.entered
      ? `<button type="button" class="link small" data-reset-income="${src.id}">Reset to ${src.kind === 'variable' ? 'estimate' : 'usual'} (${money(usual.value)})</button>`
      : src.kind === 'variable'
        ? `<span class="muted small">${st.count ? `Estimate: her ${st.count}-month average` : 'Estimate: typical month'}. Enter the real amount when you know it.</span>`
        : '<span class="muted small">Usual amount. Change it if this month was different.</span>';
    return `<div class="budget-row">
      <label class="row-field"><span>${esc(src.name)}${src.kind === 'variable' ? ' <span class="tag">varies</span>' : ''}</span>
        ${moneyInput(`inc_${src.id}`, r.entered ? r.value : '', `placeholder="${money(usual.value)}" data-income="${src.id}"`)}</label>
      ${hint}
      ${st?.count ? `<div class="muted small">Recent months: avg ${money(st.avg)} · low ${money(st.low)} · high ${money(st.high)}</div>` : ''}
    </div>`;
  };

  return {
    html: `
    <header class="page-head"><h1>Budget</h1></header>
    <div class="month-switch card">
      <button class="icon-btn" id="mPrev" aria-label="Previous month">‹</button>
      <b>${monthName(key)}</b>
      <button class="icon-btn" id="mNext" aria-label="Next month" ${key >= shiftMonthKey(thisMonth, 1) ? 'disabled' : ''}>›</button>
    </div>
    ${key !== thisMonth ? `<button class="link small pad" id="mToday">Back to this month</button>` : ''}

    <section class="card hero" id="bSummary"></section>
    <section class="card" id="bUpdates"></section>

    <section class="card stack">
      <div class="row-between"><h2>Income <span class="muted small">(take-home)</span></h2><button class="link small" id="addIncome">+ Source</button></div>
      ${S0.incomeRows.map(incomeRow).join('')}
      <button class="link small" id="editIncomes">Edit income sources</button>
    </section>

    <section class="card stack">
      <div class="row-between"><h2>Bills</h2><button class="link small" id="addBill">+ Bill</button></div>
      ${dueSoon.length ? `<div class="small muted">Coming up: ${dueSoon.map((b) => `${esc(b.name)} (${ordinal(b.dueDay)})`).join(' · ')}</div>` : ''}
      ${data.bills.length ? '' : '<p class="muted small">No bills yet. Add rent, utilities, phones, groceries and so on.</p>'}
      ${S0.billRows
        .map(
          (r) => `<div class="budget-row">
          <div class="row-field">
            <button type="button" class="link bill-name" data-edit-bill="${r.bill.id}">${esc(r.bill.name)}${r.bill.dueDay ? ` <span class="muted small">· ${ordinal(r.bill.dueDay)}</span>` : ''}</button>
            ${moneyInput(`bill_${r.bill.id}`, r.entered ? r.value : '', `placeholder="${money(r.bill.amount)}" data-bill="${r.bill.id}"`)}
          </div>
          ${r.entered ? `<button type="button" class="link small" data-reset-bill="${r.bill.id}">Reset to usual (${money(r.bill.amount)})</button>` : ''}
        </div>`,
        )
        .join('')}
      ${loansNow.length ? `<h3 class="small muted">Loan payments <span class="muted">(from Debts)</span></h3>
        ${loansNow.map((l) => `<div class="row-field static"><span>${esc(l.name)}</span><span>${money(l.payment)}</span></div>`).join('')}` : ''}
      <p class="muted small">Tap a bill's name to change its usual amount or due day. An amount typed here only changes ${monthName(key, true)}.</p>
    </section>

    <section class="card">
      <div class="row-between"><h2>Month by month</h2>
        <button class="link small" id="bTableToggle">${budgetTable ? 'Show chart' : 'Show table'}</button></div>
      <div id="bChart"></div>
    </section>`,
    after() {
      const refresh = () => {
        renderBudgetSummary(key);
        renderBudgetChart(key);
      };
      refresh();
      const rec = () => (data.months[key] ||= { income: {}, bills: {} });
      const setVal = (kind, id, raw) => {
        const r = rec();
        r[kind] ||= {};
        if (String(raw).trim() === '') delete r[kind][id];
        else r[kind][id] = num(raw);
        persistSoon();
        refresh();
      };
      app.querySelectorAll('[data-income]').forEach((i) => i.addEventListener('input', () => setVal('income', i.dataset.income, i.value)));
      app.querySelectorAll('[data-bill]').forEach((i) => i.addEventListener('input', () => setVal('bills', i.dataset.bill, i.value)));
      // Re-render after leaving a field so reset links / hints appear, keeping focus on the next field.
      app.querySelectorAll('[data-income],[data-bill]').forEach((i) =>
        i.addEventListener('change', () =>
          setTimeout(() => {
            const next = document.activeElement?.name;
            const y = window.scrollY;
            render();
            window.scrollTo(0, y);
            if (next) app.querySelector(`[name="${next}"]`)?.focus({ preventScroll: true });
          }, 0),
        ),
      );
      app.querySelectorAll('[data-reset-income]').forEach((b) => (b.onclick = async () => {
        delete rec().income?.[b.dataset.resetIncome];
        await persist();
        render();
      }));
      app.querySelectorAll('[data-reset-bill]').forEach((b) => (b.onclick = async () => {
        delete rec().bills?.[b.dataset.resetBill];
        await persist();
        render();
      }));
      app.querySelectorAll('[data-edit-bill]').forEach((b) => (b.onclick = () => editBill(b.dataset.editBill)));
      document.getElementById('addBill').onclick = () => editBill(null);
      document.getElementById('addIncome').onclick = () => editIncome(null);
      document.getElementById('editIncomes').onclick = () => chooseIncomeToEdit();
      document.getElementById('mPrev').onclick = () => { budgetMonth = shiftMonthKey(key, -1); render(); };
      document.getElementById('mNext').onclick = () => { budgetMonth = shiftMonthKey(key, 1); render(); };
      document.getElementById('mToday')?.addEventListener('click', () => { budgetMonth = thisMonth; render(); });
      document.getElementById('bTableToggle').onclick = () => { budgetTable = !budgetTable; renderBudgetChart(key); document.getElementById('bTableToggle').textContent = budgetTable ? 'Show chart' : 'Show table'; };
    },
  };
}

function renderBudgetSummary(key) {
  const S = budgetFor(key);
  const el = document.getElementById('bSummary');
  if (!el) return;
  el.innerHTML = `
    <div class="row-between"><span class="muted">Left over in ${monthName(key, true).split(' ')[0]}</span>${S.estimated ? '<span class="tag">Estimated</span>' : ''}</div>
    <div class="hero-value ${S.leftOver < 0 ? 'bad' : ''}">${S.leftOver < 0 ? '−' : ''}${money(Math.abs(S.leftOver))}</div>
    <div class="small muted">${S.savingsRate != null ? `${Math.round(S.savingsRate * 100)}% of income ${S.leftOver < 0 ? 'overspent' : 'left after bills and loans'}` : 'Add your income to see what is left'}</div>
    <div class="hero-split three">
      <div><span class="muted small">Income</span><b>${money(S.incomeTotal)}</b></div>
      <div><span class="muted small">Bills</span><b>${money(S.billsTotal)}</b></div>
      <div><span class="muted small">Loans</span><b>${money(S.loansTotal)}</b></div>
    </div>`;
  renderBudgetUpdates(key, S);
}

function renderBudgetUpdates(key, S) {
  const el = document.getElementById('bUpdates');
  if (!el) return;
  const items = [];
  const add = (tone, html) => items.push(`<li class="upd t-${tone}"><span class="uicon" aria-hidden="true">${{ good: '✓', warn: '!', info: 'i' }[tone]}</span><div>${html}</div></li>`);
  const prevKey = shiftMonthKey(key, -1);
  const P = budgetFor(prevKey);
  const withoutThis = Object.fromEntries(Object.entries(data.months).filter(([k]) => k !== key));
  const U = budgetFor(key, withoutThis);

  for (const r of S.incomeRows) {
    if (r.source.kind !== 'variable') continue;
    if (r.isEstimate) {
      add('info', `<b>${esc(r.source.name)}</b> for ${monthName(key, true).split(' ')[0]} is an estimate (${money(r.value)}). Enter the real amount when you know it and everything here updates.`);
      continue;
    }
    const st = variableIncomeStats(r.source.id, data.months, key);
    if (!st.count) continue;
    const d = r.value - st.avg;
    if (Math.abs(d) < 1) add('info', `<b>${esc(r.source.name)}</b> matched the recent average of ${money(st.avg)}.`);
    else
      add(d > 0 ? 'good' : 'warn', `<b>${esc(r.source.name)}</b>: ${money(r.value)}, which is ${money(Math.abs(d))} ${d > 0 ? 'above' : 'below'} the recent average of ${money(st.avg)}. That's ${money(Math.abs(d))} ${d > 0 ? 'more' : 'less'} left over than a typical month.`);
  }
  for (const r of S.incomeRows) {
    if (r.source.kind === 'variable' || !r.entered) continue;
    const d = r.value - (r.source.amount || 0);
    if (Math.abs(d) >= 1) add(d > 0 ? 'good' : 'warn', `<b>${esc(r.source.name)}</b> is ${money(Math.abs(d))} ${d > 0 ? 'more' : 'less'} than usual this month.`);
  }
  const billDiff = S.billsTotal - U.billsTotal;
  if (Math.abs(billDiff) >= 1)
    add(billDiff > 0 ? 'warn' : 'good', `Bills are ${money(Math.abs(billDiff))} ${billDiff > 0 ? 'higher' : 'lower'} than usual this month.`);

  const freed = loanPaymentsFor(prevKey).filter((l) => !loanPaymentsFor(key).some((x) => x.id === l.id));
  for (const l of freed) add('good', `<b>${esc(l.name)}</b> is paid off, so ${money(l.payment)}/mo is freed up. 🎉`);

  if (P.incomeTotal > 0) {
    const d = S.leftOver - P.leftOver;
    if (Math.abs(d) >= 1) add(d > 0 ? 'good' : 'info', `Left over is ${money(Math.abs(d))} ${d > 0 ? 'more' : 'less'} than ${monthName(prevKey, true).split(' ')[0]} (${money(P.leftOver)}).`);
  }

  const cs = sortedCheckins();
  const t = totalsAt(cs, cs.length - 1);
  const outflow = monthlyOutflow();
  const efMonths = outflow > 0 ? (t.bank + t.cash) / outflow : null;
  let action = '';
  if (S.incomeTotal <= 0) {
    add('info', 'Enter your take-home pay above to see what is left each month.');
  } else if (S.leftOver < 0) {
    const short = -S.leftOver;
    add('warn', `You're short <b>${money(short)}</b> this month, so it will come out of savings.${efMonths != null ? ` That leaves about ${Math.max(0, (t.bank + t.cash - short) / outflow).toFixed(1)} months of emergency fund.` : ''}`);
  } else if (S.leftOver > 0) {
    const efGoal = data.settings.efMonths;
    if (efMonths != null && efMonths < efGoal) {
      const need = efGoal * outflow - (t.bank + t.cash);
      add('info', `Your emergency fund covers ${efMonths.toFixed(1)} of ${efGoal} months. Saving the ${money(S.leftOver)} gets you ${money(Math.min(need, S.leftOver))} closer${need > S.leftOver ? ` (${money(need)} to go)` : ', which reaches the goal'}.`);
    }
    const ls = loanList();
    if (ls.length) {
      const extra = Math.max(25, Math.floor(S.leftOver / 2 / 25) * 25);
      const base = simulateDebts(ls, 0, 'minimum');
      const plan = simulateDebts(ls, extra, 'avalanche');
      if (base.feasible && plan.feasible && base.months > plan.months) {
        add('good', `If you put ${money(extra)}/mo (about half of what's left) toward debt, you'd be debt-free <b>${monthsText(base.months - plan.months)} sooner</b> and save <b>${money(base.totalInterest - plan.totalInterest)}</b> in interest.`);
        action = `<button class="btn small" id="toDebts" data-extra="${extra}">Plan ${money(extra)}/mo in Debts →</button>`;
      }
    } else {
      add('good', `${money(S.leftOver)} left over. Saving it all would add ${money(S.leftOver * 12)} a year.`);
    }
  }
  el.innerHTML = `<h2>Updates</h2><ul class="updates">${items.join('')}</ul>${action}`;
  document.getElementById('toDebts')?.addEventListener('click', (e) => {
    viewDebts.extra = Number(e.currentTarget.dataset.extra);
    go('debts');
  });
}

function budgetMonthsRange(key) {
  const keys = Object.keys(data.months).filter((k) => Object.keys(data.months[k].income || {}).length || Object.keys(data.months[k].bills || {}).length);
  const first = [...keys, key].sort()[0];
  const out = [];
  for (let k = first; k <= key && out.length < 60; k = shiftMonthKey(k, 1)) out.push(k);
  return out.slice(-12);
}

function renderBudgetChart(key) {
  const host = document.getElementById('bChart');
  if (!host) return;
  const ks = budgetMonthsRange(key);
  const rows = ks.map((k) => ({ k, s: budgetFor(k) }));
  if (budgetTable) {
    host.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Month</th><th>Income</th><th>Spending</th><th>Left over</th></tr></thead><tbody>
      ${rows.map(({ k, s }) => `<tr><td>${monthName(k, false)}${s.estimated ? '*' : ''}</td><td>${money(s.incomeTotal)}</td><td>${money(s.spending)}</td><td class="${s.leftOver < 0 ? 'bad' : ''}"><b>${money(s.leftOver)}</b></td></tr>`).reverse().join('')}
      </tbody></table></div>${rows.some((r) => r.s.estimated) ? '<p class="muted small">* includes estimated income</p>' : ''}`;
    return;
  }
  if (rows.length < 2) {
    host.innerHTML = '<p class="muted small chart-empty">The chart appears once you have two months of income entered. Use ‹ to fill in last month.</p>';
    return;
  }
  lineChart(host, {
    dates: ks.map((k) => {
      const [y, m] = k.split('-').map(Number);
      return new Date(y, m - 1, 1);
    }),
    series: [
      { name: 'Income', color: 'var(--series-1)', values: rows.map((r) => r.s.incomeTotal) },
      { name: 'Spending', color: 'var(--series-2)', values: rows.map((r) => r.s.spending) },
      { name: 'Left over', color: 'var(--series-3)', values: rows.map((r) => r.s.leftOver) },
    ],
    format: (v) => money(v),
    height: 220,
  });
}

function editBill(id) {
  const b = id ? data.bills.find((x) => x.id === id) : { name: '', amount: '', dueDay: '' };
  openDialog(
    `<h2>${id ? 'Edit bill' : 'New bill'}</h2>
    <div class="stack">
      <label>Name <input name="name" value="${esc(b.name)}" required placeholder="e.g. Electric"></label>
      <label>Usual monthly amount ${moneyInput('amount', b.amount)}</label>
      <label>Due day of month (optional) <input name="dueDay" inputmode="numeric" value="${b.dueDay || ''}" placeholder="e.g. 15"></label>
      <p class="muted small">For a bill that changes, enter a typical amount. You can type the real amount for any month on the Budget tab.</p>
    </div>
    <div class="dialog-actions">
      ${id ? '<button class="btn danger" value="delete" formnovalidate>Delete</button>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="save">Save</button>
    </div>`,
  ).then(async (res) => {
    if (!res || res.action === 'cancel') return;
    if (res.action === 'delete') {
      if (!(await confirmBox(`Delete the bill "${b.name}"?`))) return;
      data.bills = data.bills.filter((x) => x !== b);
      for (const m of Object.values(data.months)) delete m.bills?.[id];
    } else {
      const f = res.form;
      const day = Math.round(num(f.dueDay.value));
      Object.assign(b, { name: f.name.value.trim() || 'Bill', amount: num(f.amount.value), dueDay: day >= 1 && day <= 31 ? day : null });
      if (!id) data.bills.push({ id: uid(), ...b });
    }
    await persist();
    render();
  });
}

function editIncome(id) {
  const src = id ? data.incomes.find((x) => x.id === id) : { name: '', owner: 'joint', kind: 'fixed', amount: '' };
  openDialog(
    `<h2>${id ? 'Edit income source' : 'New income source'}</h2>
    <div class="stack">
      <label>Name <input name="name" value="${esc(src.name)}" required placeholder="e.g. Side job"></label>
      <label>Whose <select name="owner">
        <option value="me" ${src.owner === 'me' ? 'selected' : ''}>${esc(data.settings.names.me)}</option>
        <option value="wife" ${src.owner === 'wife' ? 'selected' : ''}>${esc(data.settings.names.wife)}</option>
        <option value="joint" ${src.owner === 'joint' ? 'selected' : ''}>Joint / other</option>
      </select></label>
      <label>Pay is <select name="kind">
        <option value="fixed" ${src.kind === 'fixed' ? 'selected' : ''}>The same every month</option>
        <option value="variable" ${src.kind === 'variable' ? 'selected' : ''}>Different every month</option>
      </select></label>
      <label>Usual / typical monthly take-home ${moneyInput('amount', src.amount)}</label>
      <p class="muted small">For pay that varies, this is used until a few months are entered. After that, the app estimates from the recent average.</p>
    </div>
    <div class="dialog-actions">
      ${id ? '<button class="btn danger" value="delete" formnovalidate>Delete</button>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="save">Save</button>
    </div>`,
  ).then(async (res) => {
    if (!res || res.action === 'cancel') return;
    if (res.action === 'delete') {
      if (!(await confirmBox(`Delete "${src.name}" and its monthly history?`))) return;
      data.incomes = data.incomes.filter((x) => x !== src);
      for (const m of Object.values(data.months)) delete m.income?.[id];
    } else {
      const f = res.form;
      Object.assign(src, { name: f.name.value.trim() || 'Income', owner: f.owner.value, kind: f.kind.value, amount: num(f.amount.value) });
      if (!id) data.incomes.push({ id: uid(), ...src });
    }
    await persist();
    render();
  });
}

async function chooseIncomeToEdit() {
  if (data.incomes.length === 1) return editIncome(data.incomes[0].id);
  const res = await openDialog(`<h2>Edit which source?</h2>
    <div class="stack">${data.incomes.map((s) => `<button class="btn" value="${s.id}">${esc(s.name)}</button>`).join('')}</div>
    <div class="dialog-actions"><button class="btn" value="cancel">Cancel</button></div>`);
  if (res && res.action !== 'cancel') editIncome(res.action);
}

// ---------------------------------------------------------------- debts

function viewDebts() {
  const ls = loanList();
  const allLoans = loans();
  const extra = viewDebts.extra ?? 200;
  const bal = currentBalances();

  if (!allLoans.length) {
    return {
      html: `<header class="page-head"><h1>Debts</h1></header>
      <section class="card"><p>No loans tracked. 🎉</p><button class="btn" id="addLoanBtn">+ Add a loan</button></section>`,
      after() {
        document.getElementById('addLoanBtn').onclick = () => editAccount(null, 'loan');
      },
    };
  }

  const loanCards = allLoans
    .map((a) => {
      const b = bal[a.id];
      const L = a.loan || {};
      const am = b > 0 ? amortize(b, L.apr || 0, L.payment || 0) : null;
      const paidPct = L.original > 0 ? Math.min(100, Math.max(0, (1 - b / L.original) * 100)) : null;
      const equity = L.collateral ? L.collateral - b : null;
      return `<div class="card loan" data-loan="${a.id}">
        <div class="row-between"><h2>${esc(a.name)}</h2><button class="link small" data-editacc="${a.id}">Edit</button></div>
        <div class="loan-bal">${money(b)} <span class="muted small">owed</span></div>
        ${paidPct != null ? `<div class="bar" role="progressbar" aria-valuenow="${paidPct.toFixed(0)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${paidPct}%"></span></div><div class="muted small">${paidPct.toFixed(0)}% paid off of ${money(L.original)}</div>` : ''}
        <dl class="facts">
          <div><dt>APR</dt><dd>${L.apr ?? 0}%</dd></div>
          <div><dt>Payment</dt><dd>${money(L.payment)}/mo</dd></div>
          <div><dt>Paid off</dt><dd>${b <= 0 ? '✓ Done' : am.feasible ? fmtMonth(addMonths(new Date(), am.months)) : '<span class="bad">Payment too low</span>'}</dd></div>
          <div><dt>Interest left</dt><dd>${b <= 0 ? '$0' : am.feasible ? money(am.totalInterest) : '—'}</dd></div>
          ${equity != null ? `<div><dt>${equity >= 0 ? 'Equity' : 'Upside-down'}</dt><dd class="${equity >= 0 ? '' : 'bad'}">${money(Math.abs(equity))}</dd></div>` : ''}
        </dl>
        ${b > 0 && am.feasible ? `<details class="whatif"><summary>What if I pay extra?</summary>
          <label class="row-field"><span>Extra per month</span>${moneyInput('x', 100, `data-whatif="${a.id}"`)}</label>
          <p class="whatif-out small" id="wo_${a.id}"></p></details>` : ''}
      </div>`;
    })
    .join('');

  return {
    html: `
    <header class="page-head"><h1>Debts</h1><button class="btn small" id="addLoanBtn">+ Loan</button></header>
    ${loanCards}

    ${ls.length ? `<section class="card">
      <h2>Payoff plan</h2>
      <p class="muted small">How fast you'd be debt-free if you put extra money toward debt each month. When a loan is paid off, its payment rolls to the next one.</p>
      <label class="row-field"><span>Extra per month</span>${moneyInput('extra', extra, 'id="extraIn"')}</label>
      <input type="range" id="extraRange" min="0" max="2000" step="25" value="${Math.min(2000, extra)}" aria-label="Extra per month">
      <div id="strategyOut"></div>
    </section>` : ''}

    ${ls.length ? `<section class="card" id="pvk">
      <h2>Pay it off now, or keep paying?</h2>
      <p class="muted small">Compares using cash to pay a loan in full against keeping the cash in savings. It includes insurance savings for vehicles (full coverage → liability only).</p>
      <form id="pvkForm" class="stack">
        <label>Loan <select name="loan">${ls.map((l) => `<option value="${l.id}" ${viewDebts.pvkLoan === l.id ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>
        <div id="pvkFields"></div>
      </form>
      <div id="pvkOut"></div>
    </section>` : ''}
    `,
    after() {
      document.getElementById('addLoanBtn').onclick = () => editAccount(null, 'loan');
      app.querySelectorAll('[data-editacc]').forEach((b) => (b.onclick = () => editAccount(b.dataset.editacc)));

      // what-if per loan
      app.querySelectorAll('[data-whatif]').forEach((inp) => {
        const update = () => {
          const a = data.accounts.find((x) => x.id === inp.dataset.whatif);
          const b = bal[a.id];
          const base = amortize(b, a.loan.apr, a.loan.payment);
          const w = amortize(b, a.loan.apr, a.loan.payment, num(inp.value));
          document.getElementById(`wo_${a.id}`).innerHTML = w.feasible
            ? `Paid off <b>${fmtMonth(addMonths(new Date(), w.months))}</b>, which is <b>${monthsText(base.months - w.months)} sooner</b>, and saves <b class="ok">${money(base.totalInterest - w.totalInterest)}</b> in interest.`
            : '';
        };
        inp.addEventListener('input', update);
        update();
      });

      // strategy
      if (ls.length) {
        const ein = document.getElementById('extraIn');
        const er = document.getElementById('extraRange');
        const out = document.getElementById('strategyOut');
        const upd = () => {
          const x = num(ein.value);
          viewDebts.extra = x;
          const base = simulateDebts(ls, 0, 'minimum');
          const sb = simulateDebts(ls, x, 'snowball');
          const av = simulateDebts(ls, x, 'avalanche');
          const row = (name, r, desc) => `<tr><th>${name}<div class="muted small">${desc}</div></th>
            <td>${r.feasible ? fmtMonth(addMonths(new Date(), r.months)) : '—'}</td>
            <td>${r.feasible ? money(r.totalInterest) : '—'}</td></tr>`;
          const best = av.totalInterest <= sb.totalInterest ? av : sb;
          out.innerHTML = `<table class="compare"><thead><tr><th></th><th>Debt-free</th><th>Interest</th></tr></thead><tbody>
            ${row('Minimums only', base, 'no extra')}
            ${ls.length > 1 ? row('Snowball', sb, 'smallest balance first') : ''}
            ${row(ls.length > 1 ? 'Avalanche' : `+${money(x)}/mo`, av, ls.length > 1 ? 'highest interest first' : 'extra on this loan')}
          </tbody></table>
          ${base.feasible && best.feasible && x > 0 ? `<p class="small">Paying ${money(x)} extra a month makes you debt-free <b>${monthsText(base.months - best.months)} sooner</b> and saves <b class="ok">${money(base.totalInterest - best.totalInterest)}</b>.</p>` : ''}
          ${ls.length > 1 ? `<p class="small muted">Order (avalanche): ${av.order.map((o) => esc(o.name)).join(' → ')}<br>Order (snowball): ${sb.order.map((o) => esc(o.name)).join(' → ')}</p>
          <p class="small muted">Avalanche saves the most money. Snowball gives quicker wins, which helps some people stay motivated. The difference here is ${money(Math.abs(sb.totalInterest - av.totalInterest))}.</p>` : ''}`;
        };
        ein.addEventListener('input', () => {
          er.value = Math.min(2000, num(ein.value));
          upd();
        });
        er.addEventListener('input', () => {
          ein.value = er.value;
          upd();
        });
        upd();

        // payoff vs keep
        const pf = document.getElementById('pvkForm');
        const fields = () => {
          const l = ls.find((x) => x.id === pf.loan.value) || ls[0];
          viewDebts.pvkLoan = l.id;
          const L = l.acc.loan;
          const cur = totalsAt(sortedCheckins(), data.checkins.length - 1);
          document.getElementById('pvkFields').innerHTML = `
            <div class="grid2">
              <label class="small">Payoff amount ${moneyInput('balance', l.balance)}</label>
              <label class="small">APR % <input name="apr" inputmode="decimal" value="${L.apr}"></label>
              <label class="small">Monthly payment ${moneyInput('payment', L.payment)}</label>
              <label class="small">Vehicle value ${moneyInput('collateral', L.collateral || '', 'placeholder="optional"')}</label>
              <label class="small">Insurance now (full)/mo ${moneyInput('insFull', L.insFull || '', 'placeholder="$0"')}</label>
              <label class="small">Liability-only quote/mo ${moneyInput('insLiability', L.insLiability || '', 'placeholder="$0"')}</label>
              <label class="small">Cash available ${moneyInput('cash', Math.round(cur.bank + cur.cash))}</label>
              <label class="small">Monthly expenses ${moneyInput('expenses', Math.round(monthlyOutflow()) || '', 'placeholder="$0"')}</label>
              <label class="small">Emergency fund (months) <input name="efMonths" inputmode="decimal" value="${data.settings.efMonths}"></label>
              <label class="small">Savings APY % <input name="apy" inputmode="decimal" value="${data.settings.savingsApy}"></label>
            </div>`;
        };
        const calc = () => {
          const g = (n) => num(pf[n].value);
          const l = ls.find((x) => x.id === pf.loan.value);
          // remember insurance quotes & vehicle value on the loan
          Object.assign(l.acc.loan, { insFull: g('insFull'), insLiability: g('insLiability'), collateral: g('collateral') || null });
          persistSoon(600);
          const r = payoffVsKeep({
            balance: g('balance'), apr: g('apr'), payment: g('payment'),
            insFull: g('insFull'), insLiability: g('insLiability'), cash: g('cash'),
            monthlyExpenses: g('expenses'), efMonths: g('efMonths'), savingsApy: g('apy'),
            collateral: g('collateral') || null,
          });
          const icon = { good: '✓', warning: '!', neutral: '≈' }[r.tone];
          document.getElementById('pvkOut').innerHTML = `
            <div class="verdict ${r.tone}"><span class="vicon" aria-hidden="true">${icon}</span><div>${r.verdict}</div></div>
            <dl class="facts wide">
              <div><dt>Freed up each month</dt><dd class="ok">${money(r.freedMonthly)}</dd></div>
              <div><dt>…from insurance</dt><dd>${money(r.insSavingsMonthly)}</dd></div>
              <div><dt>Interest you'd skip (next 12 mo)</dt><dd>${money(r.firstYearInterest)}</dd></div>
              <div><dt>Interest left on the loan</dt><dd>${money(r.remainingInterest)}</dd></div>
              <div><dt>Effective return of paying off</dt><dd><b>${r.effectiveReturnPct.toFixed(1)}%</b></dd></div>
              <div><dt>Savings interest you'd give up/yr</dt><dd>${money(r.lostSavingsInterestYr)}</dd></div>
              <div><dt>Net gain in year one</dt><dd class="${r.netYearlyGain >= 0 ? 'ok' : 'bad'}">${signed(r.netYearlyGain)}</dd></div>
              <div><dt>Total saved over loan life</dt><dd>${money(r.lifetimeSavings)}</dd></div>
              <div><dt>Cash left after payoff</dt><dd class="${r.cashAfter < 0 ? 'bad' : ''}">${money(r.cashAfter)}</dd></div>
              <div><dt>Emergency fund target</dt><dd>${r.efTarget ? money(r.efTarget) : '<span class="muted">set expenses</span>'}</dd></div>
              ${r.underwater != null ? `<div><dt>${r.underwater > 0 ? 'Owe more than it is worth by' : 'Equity in vehicle'}</dt><dd class="${r.underwater > 0 ? 'bad' : ''}">${money(Math.abs(r.underwater))}</dd></div>` : ''}
            </dl>
            ${r.partial ? `<p class="small">Instead of paying it all off, you could pay <b>${money(r.partial.lumpSum)}</b> now and keep your emergency fund. That pays it off <b>${monthsText(r.partial.monthsSooner)} sooner</b> and saves <b class="ok">${money(r.partial.interestSaved)}</b> in interest. Full coverage is usually still required until the loan is paid off.</p>` : ''}
            <details class="small"><summary>Things to weigh</summary><ul class="tips">
              <li>With liability only, if the vehicle is totaled or stolen, you get nothing for it. On an older vehicle in rough shape, that payout would be small anyway.</li>
              <li>Keep cash for repairs. A vehicle in bad shape will need them, and those bills come regardless.</li>
              <li>After payoff, put the freed ${money(r.freedMonthly)}/mo straight into savings or the next debt. That's what makes it pay off.</li>
              <li>If you owe more than it's worth, paying it off lets you sell or scrap it later without having to cover the gap first.</li>
              <li>Ask your insurer for the exact liability-only price. The savings are often bigger than people expect.</li>
            </ul></details>`;
        };
        fields();
        calc();
        pf.loan.onchange = () => {
          fields();
          calc();
        };
        pf.addEventListener('input', (e) => e.target.name !== 'loan' && calc());
      }
    },
  };
}

// ---------------------------------------------------------------- goals

function goalProgress(g) {
  const series = goalSeries(g);
  const cur = series.at(-1)?.v ?? 0;
  if (g.kind === 'payoff') {
    const start = series.find((p) => p.v > 0)?.v || cur;
    const pct = start > 0 ? Math.max(0, Math.min(1, 1 - cur / start)) : 1;
    return { cur, target: 0, pct, done: cur <= 0, proj: projectTarget(series, 0), start };
  }
  const pct = g.target > 0 ? Math.max(0, Math.min(1, cur / g.target)) : 0;
  return { cur, target: g.target, pct, done: cur >= g.target, proj: projectTarget(series, g.target) };
}

function goalRow(g) {
  const p = goalProgress(g);
  let projTxt = '';
  if (p.done) projTxt = '<span class="ok">✓ Reached</span>';
  else if (p.proj.status === 'ontrack') {
    const late = g.targetDate && p.proj.date > parseDate(g.targetDate);
    projTxt = `On pace for <b>${fmtMonth(p.proj.date)}</b>${g.targetDate ? (late ? ` <span class="warn">· behind target ${fmtMonth(parseDate(g.targetDate))}</span>` : ' <span class="ok">· on track</span>') : ''}`;
  } else if (p.proj.status === 'offtrack') projTxt = '<span class="warn">Moving the wrong way lately</span>';
  else projTxt = '<span class="muted">Projection after more check-ins</span>';
  const need =
    g.targetDate && !p.done && g.kind !== 'payoff'
      ? (() => {
          const mo = Math.max(1, (parseDate(g.targetDate) - Date.now()) / (DAY * 30.44));
          return ` · need ${money((g.target - p.cur) / mo)}/mo`;
        })()
      : '';
  return `<div class="goal" data-goal="${g.id}">
    <div class="row-between"><b>${esc(g.name)}</b><span class="small">${p.done ? '' : `${Math.round(p.pct * 100)}%`}</span></div>
    <div class="bar ${p.done ? 'done' : ''}" role="progressbar" aria-valuenow="${Math.round(p.pct * 100)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${p.pct * 100}%"></span></div>
    <div class="small muted">${g.kind === 'payoff' ? `${money(p.cur)} left of ${money(p.start)}` : `${money(p.cur)} of ${money(g.target)}`}${need}</div>
    <div class="small">${projTxt}</div>
  </div>`;
}

function viewGoals() {
  const s = data.settings;
  const bankCash = data.accounts.filter((a) => a.type === 'bank' || a.type === 'cash').map((a) => a.id);
  const suggestions = [];
  const outflow = monthlyOutflow();
  if (outflow > 0 && !data.goals.some((g) => g.preset === 'ef'))
    suggestions.push(['ef', `Emergency fund (${s.efMonths} months · ${money(outflow * s.efMonths)})`]);
  for (const l of loans()) if (!data.goals.some((g) => g.kind === 'payoff' && g.accountIds[0] === l.id)) suggestions.push([`pay:${l.id}`, `Pay off ${l.name}`]);

  return {
    html: `
    <header class="page-head"><h1>Goals</h1><button class="btn small" id="addGoal">+ Goal</button></header>
    ${data.goals.length ? `<section class="card goals">${data.goals.map(goalRow).join('')}</section>` : '<section class="card"><p class="muted">No goals yet. Add one, or start with a suggestion below.</p></section>'}
    ${suggestions.length ? `<section class="card"><h2>Suggestions</h2><div class="chips">${suggestions.map(([k, t]) => `<button class="chip" data-sugg="${k}">+ ${esc(t)}</button>`).join('')}</div></section>` : ''}
    <p class="muted small pad">Projections use the trend from your last 6 check-ins. Tap a goal to edit it.</p>`,
    after() {
      document.getElementById('addGoal').onclick = () => editGoal(null);
      app.querySelectorAll('[data-goal]').forEach((el) => (el.onclick = () => editGoal(el.dataset.goal)));
      app.querySelectorAll('[data-sugg]').forEach(
        (b) =>
          (b.onclick = async () => {
            const k = b.dataset.sugg;
            if (k === 'ef') data.goals.push({ id: uid(), preset: 'ef', name: 'Emergency fund', kind: 'amount', accountIds: bankCash, target: Math.round(outflow * s.efMonths), targetDate: '' });
            else {
              const l = data.accounts.find((a) => a.id === k.slice(4));
              data.goals.push({ id: uid(), name: `Pay off ${l.name}`, kind: 'payoff', accountIds: [l.id], target: 0, targetDate: '' });
            }
            await persist();
            render();
          }),
      );
    },
  };
}

function editGoal(id) {
  const g = id ? data.goals.find((x) => x.id === id) : { name: '', kind: 'amount', accountIds: [], target: '', targetDate: '' };
  const assetAccs = activeAccounts().filter((a) => a.type !== 'loan');
  openDialog(
    `<h2>${id ? 'Edit goal' : 'New goal'}</h2>
    <div class="stack">
      <label>Name <input name="name" value="${esc(g.name)}" required placeholder="e.g. Vacation fund"></label>
      <label>Type <select name="kind">
        <option value="amount" ${g.kind === 'amount' ? 'selected' : ''}>Grow account(s) to an amount</option>
        <option value="networth" ${g.kind === 'networth' ? 'selected' : ''}>Reach a net worth</option>
        <option value="payoff" ${g.kind === 'payoff' ? 'selected' : ''}>Pay off a loan</option>
      </select></label>
      <fieldset class="k-amount"><legend class="small">Counts these accounts</legend>
        ${assetAccs.map((a) => `<label class="check"><input type="checkbox" name="acc" value="${a.id}" ${g.accountIds.includes(a.id) ? 'checked' : ''}> ${esc(a.name)}</label>`).join('')}
      </fieldset>
      <label class="k-payoff">Loan <select name="loan">${loans().map((a) => `<option value="${a.id}" ${g.accountIds[0] === a.id ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
      <label class="k-target">Target amount ${moneyInput('target', g.target)}</label>
      <label>Target date (optional) <input type="date" name="targetDate" value="${g.targetDate || ''}"></label>
    </div>
    <div class="dialog-actions">
      ${id ? '<button class="btn danger" value="delete" formnovalidate>Delete</button>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="save">Save</button>
    </div>`,
    (form) => {
      const sync = () => {
        const k = form.kind.value;
        form.querySelector('.k-amount').hidden = k !== 'amount';
        form.querySelector('.k-payoff').hidden = k !== 'payoff';
        form.querySelector('.k-target').hidden = k === 'payoff';
      };
      form.kind.onchange = sync;
      sync();
    },
  ).then(async (res) => {
    if (!res) return;
    const { action, form } = res;
    if (action === 'delete') {
      data.goals = data.goals.filter((x) => x.id !== id);
    } else if (action === 'save') {
      const k = form.kind.value;
      Object.assign(g, {
        name: form.name.value.trim() || 'Goal',
        kind: k,
        accountIds: k === 'payoff' ? [form.loan.value] : k === 'amount' ? [...form.querySelectorAll('[name=acc]:checked')].map((c) => c.value) : [],
        target: k === 'payoff' ? 0 : num(form.target.value),
        targetDate: form.targetDate.value,
      });
      if (!id) data.goals.push({ id: uid(), ...g });
    } else return;
    await persist();
    render();
  });
}

// ---------------------------------------------------------------- settings

function viewSettings() {
  const s = data.settings;
  const byType = TYPE_ORDER.map((t) => [t, data.accounts.filter((a) => a.type === t)]).filter(([, l]) => l.length);
  return {
    html: `
    <header class="page-head"><h1>Settings</h1></header>

    <section class="card">
      <div class="row-between"><h2>Accounts</h2><button class="btn small" id="addAcc">+ Account</button></div>
      ${byType
        .map(
          ([t, list]) => `<h3 class="small muted">${TYPES[t].label}</h3><ul class="acc-list">${list
            .map(
              (a) => `<li><button class="acc" data-acc="${a.id}"><span>${esc(a.name)}${a.archived ? ' <span class="muted small">(hidden)</span>' : ''}</span>
              <span class="muted small">${a.type === 'k401' ? esc(personName(a.owner)) : a.type === 'loan' ? `${a.loan?.apr ?? 0}% · ${money(a.loan?.payment)}/mo` : ''} ›</span></button></li>`,
            )
            .join('')}</ul>`,
        )
        .join('')}
    </section>

    <form class="card stack" id="prefs">
      <h2>Household</h2>
      <div class="grid2">
        <label class="small">Your name <input name="me" value="${esc(s.names.me)}"></label>
        <label class="small">Wife's name <input name="wife" value="${esc(s.names.wife)}"></label>
        <div class="small muted">Monthly spending<br><b class="plain">${money(monthlyOutflow())}</b> <button type="button" class="link small" data-route="budget">from bills + loans →</button></div>
        <label class="small">Emergency fund goal (months) <input name="efMonths" inputmode="decimal" value="${s.efMonths}"></label>
        <label class="small">Savings account APY % <input name="savingsApy" inputmode="decimal" value="${s.savingsApy}"></label>
        <label class="small">Auto-lock after <select name="autoLockMin">
          ${[[0, 'Immediately'], [1, '1 minute'], [2, '2 minutes'], [5, '5 minutes'], [15, '15 minutes']].map(([v, t]) => `<option value="${v}" ${s.autoLockMin == v ? 'selected' : ''}>${t}</option>`).join('')}
        </select></label>
      </div>
    </form>

    <section class="card stack">
      <h2>Security</h2>
      <div class="row-between"><span>Fingerprint unlock</span><span id="bioCtl" class="muted small">checking…</span></div>
      <button class="btn" id="changePin">Change PIN</button>
      <button class="btn" id="lockNow">Lock now</button>
    </section>

    <section class="card stack">
      <h2>Backup</h2>
      <p class="muted small">Your data lives only on this phone. Save an encrypted backup file regularly (to Google Drive or Files) so a lost phone or a cleared browser doesn't erase your history. You'll need your PIN to restore it.
      ${s.lastBackup ? `<br>Last backup: <b>${fmtDate(new Date(s.lastBackup))}</b>` : '<br><b class="warn">No backup yet.</b>'}</p>
      <button class="btn primary" id="exportBtn">Save backup file</button>
      <button class="btn" id="importBtn">Restore from backup…</button>
    </section>

    <section class="card stack">
      <h2>Danger zone</h2>
      <button class="btn danger" id="wipe">Erase all data on this phone</button>
    </section>
    <p class="muted small pad">Household Finance · stored encrypted on this device only</p>`,
    async after() {
      document.getElementById('addAcc').onclick = () => editAccount(null);
      app.querySelectorAll('[data-acc]').forEach((b) => (b.onclick = () => editAccount(b.dataset.acc)));
      const p = document.getElementById('prefs');
      p.addEventListener('change', async () => {
        Object.assign(s, {
          names: { me: p.me.value.trim() || 'Me', wife: p.wife.value.trim() || 'Wife' },
          efMonths: num(p.efMonths.value) || 3,
          savingsApy: num(p.savingsApy.value),
          autoLockMin: Number(p.autoLockMin.value),
        });
        await persist();
        toast('Saved');
      });
      document.getElementById('lockNow').onclick = lockApp;
      document.getElementById('changePin').onclick = changePinFlow;
      document.getElementById('exportBtn').onclick = exportFlow;
      document.getElementById('importBtn').onclick = () => importBackupFlow(false);
      document.getElementById('wipe').onclick = async () => {
        if (!(await confirmBox('Erase ALL data on this phone? This cannot be undone. Make a backup first if you might want it back.', 'Erase everything'))) return;
        await store.wipe();
        data = null;
        showSetup();
      };
      const ctl = document.getElementById('bioCtl');
      if (!(await store.bioSupported())) {
        ctl.textContent = 'Not available on this device';
      } else {
        const on = await store.bioEnabled();
        ctl.innerHTML = `<label class="switch"><input type="checkbox" ${on ? 'checked' : ''} id="bioToggle"><span></span></label>`;
        document.getElementById('bioToggle').onchange = async (e) => {
          try {
            if (e.target.checked) {
              await store.enableBio();
              toast('Fingerprint unlock on');
            } else {
              await store.disableBio();
              toast('Fingerprint unlock off');
            }
          } catch {
            e.target.checked = !e.target.checked;
            toast("Couldn't set up fingerprint");
          }
        };
      }
    },
  };
}

function editAccount(id, presetType = 'bank') {
  const a = id
    ? data.accounts.find((x) => x.id === id)
    : { name: '', type: presetType, owner: 'joint', loan: { apr: '', payment: '', original: '', collateral: '', insFull: '', insLiability: '' } };
  const L = a.loan || {};
  const bal = id ? currentBalances()[id] : '';
  const hasHistory = id && data.checkins.some((c) => c.balances[id] != null);
  openDialog(
    `<h2>${id ? 'Edit account' : 'New account'}</h2>
    <div class="stack">
      <label>Name <input name="name" value="${esc(a.name)}" required></label>
      <label>Type <select name="type" ${id ? 'disabled' : ''}>
        ${TYPE_ORDER.map((t) => `<option value="${t}" ${a.type === t ? 'selected' : ''}>${TYPES[t].label}</option>`).join('')}
      </select></label>
      <label class="f-owner">Whose 401(k)? <select name="owner">
        <option value="me" ${a.owner === 'me' ? 'selected' : ''}>${esc(data.settings.names.me)}</option>
        <option value="wife" ${a.owner === 'wife' ? 'selected' : ''}>${esc(data.settings.names.wife)}</option>
        <option value="joint" ${a.owner === 'joint' ? 'selected' : ''}>Other / joint</option>
      </select></label>
      ${id ? '' : `<label><span class="f-balname">Current balance</span> ${moneyInput('balance', '', 'placeholder="$0"')}</label>`}
      <div class="f-loan grid2">
        <label class="small">APR % <input name="apr" inputmode="decimal" value="${L.apr ?? ''}"></label>
        <label class="small">Monthly payment ${moneyInput('payment', L.payment)}</label>
        <label class="small">Original amount ${moneyInput('original', L.original, 'placeholder="for % paid"')}</label>
        <label class="small">Vehicle/asset value ${moneyInput('collateral', L.collateral, 'placeholder="optional"')}</label>
        <label class="small">Insurance now/mo ${moneyInput('insFull', L.insFull, 'placeholder="optional"')}</label>
        <label class="small">Liability-only/mo ${moneyInput('insLiability', L.insLiability, 'placeholder="optional"')}</label>
      </div>
      ${id ? `<label class="check"><input type="checkbox" name="archived" ${a.archived ? 'checked' : ''}> Hide from check-ins (closed or paid off; history is kept)</label>` : ''}
      ${id ? `<p class="muted small">Current balance ${money(bal)}. Update balances on the Check-in tab.</p>` : ''}
    </div>
    <div class="dialog-actions">
      ${id ? '<button class="btn danger" value="delete" formnovalidate>Delete</button>' : ''}
      <button class="btn" value="cancel" formnovalidate>Cancel</button>
      <button class="btn primary" value="save">Save</button>
    </div>`,
    (form) => {
      const sync = () => {
        const t = form.type.value;
        form.querySelector('.f-owner').hidden = t !== 'k401';
        form.querySelector('.f-loan').hidden = t !== 'loan';
        const bn = form.querySelector('.f-balname');
        if (bn) bn.textContent = t === 'loan' ? 'Balance owed' : 'Current balance';
      };
      form.type.onchange = sync;
      sync();
    },
  ).then(async (res) => {
    if (!res) return;
    const { action, form } = res;
    if (action === 'delete') {
      const msg = hasHistory
        ? `Delete "${a.name}" and all its history? Past net worth will change. To keep history, use "Hide from check-ins" instead.`
        : `Delete "${a.name}"?`;
      if (!(await confirmBox(msg, 'Delete'))) return;
      data.accounts = data.accounts.filter((x) => x.id !== id);
      for (const c of data.checkins) delete c.balances[id];
      data.goals = data.goals.filter((g) => !(g.kind === 'payoff' && g.accountIds[0] === id));
      for (const g of data.goals) g.accountIds = g.accountIds.filter((x) => x !== id);
    } else if (action === 'save') {
      const t = id ? a.type : form.type.value;
      a.name = form.name.value.trim() || TYPES[t].label;
      a.type = t;
      a.owner = t === 'k401' ? form.owner.value : 'joint';
      if (t === 'loan') {
        a.loan = {
          apr: num(form.apr.value), payment: num(form.payment.value), original: num(form.original.value) || null,
          collateral: num(form.collateral.value) || null, insFull: num(form.insFull.value), insLiability: num(form.insLiability.value),
        };
        if (!a.loan.original && !id) a.loan.original = num(form.balance.value);
      } else delete a.loan;
      if (id) a.archived = form.archived.checked;
      else {
        a.id = uid();
        data.accounts.push(a);
        // Put the opening balance on the latest check-in, so it shows up right away.
        let last = latestCheckin();
        if (!last) {
          last = { id: uid(), date: todayStr(), created: Date.now(), balances: {}, note: '' };
          data.checkins.push(last);
        }
        last.balances[a.id] = num(form.balance.value);
      }
    } else return;
    await persist();
    render();
  });
}

async function changePinFlow() {
  const res = await openDialog(`<h2>Change PIN</h2>
    <div class="stack">
      <label>Current PIN <input name="old" type="password" inputmode="numeric" required></label>
      <label>New PIN (4–12 digits) <input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,12}" required></label>
      <label>Confirm new PIN <input name="pin2" type="password" inputmode="numeric" required></label>
    </div>
    <div class="dialog-actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="save">Change PIN</button></div>`);
  if (!res || res.action !== 'save') return;
  const f = res.form;
  if (f.pin.value !== f.pin2.value || !/^\d{4,12}$/.test(f.pin.value)) return toast('New PINs must match and be 4–12 digits');
  try {
    await store.unlock(f.old.value);
  } catch {
    return toast('Current PIN is wrong');
  }
  await store.changePin(f.pin.value, data);
  toast('PIN changed. Older backups still use the old PIN.');
}

async function exportFlow() {
  data.settings.lastBackup = Date.now();
  const json = await store.exportBackup(data);
  await persist();
  const name = `household-finance-backup-${todayStr()}.json`;
  const file = new File([json], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Household Finance backup' });
      toast('Backup shared');
      return render();
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast('Backup saved to Downloads');
  render();
}

function importBackupFlow(fromSetup) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    const text = await file.text();
    const res = await openDialog(`<h2>Restore backup</h2>
      <p class="small">${esc(file.name)}</p>
      <p class="muted small">${fromSetup ? '' : 'This replaces everything currently in the app. '}Enter the PIN that was in use when this backup was made. It becomes your PIN on this phone.</p>
      <label>Backup PIN <input name="pin" type="password" inputmode="numeric" required></label>
      <div class="dialog-actions"><button class="btn" value="cancel" formnovalidate>Cancel</button><button class="btn primary" value="ok">Restore</button></div>`);
    if (!res || res.action !== 'ok') return;
    try {
      const restored = await store.readBackup(text, res.form.pin.value);
      await store.createVault(res.form.pin.value, restored);
      data = restored;
      migrate();
      go('dashboard');
      toast('Backup restored');
    } catch (e) {
      toast(e.message || 'Could not restore');
    }
  };
  input.click();
}

// ---------------------------------------------------------------- dialogs

/** Opens a modal. Resolves {action, form} with the clicked button's value, or null. */
function openDialog(html, setup) {
  return new Promise((resolve) => {
    dialog.innerHTML = `<form method="dialog" class="dialog-form">${html}</form>`;
    const form = dialog.querySelector('form');
    setup?.(form);
    let action = null;
    form.querySelectorAll('button[value]').forEach((b) => b.addEventListener('click', () => (action = b.value)));
    form.addEventListener('submit', (e) => {
      if (e.submitter?.value) action = e.submitter.value;
    });
    dialog.onclose = () => resolve(action ? { action, form } : null);
    dialog.showModal();
  });
}

async function confirmBox(msg, okLabel = 'Delete') {
  const r = await openDialog(`<p>${esc(msg)}</p>
    <div class="dialog-actions"><button class="btn" value="cancel">Cancel</button><button class="btn danger" value="ok">${esc(okLabel)}</button></div>`);
  return r?.action === 'ok';
}

// ---------------------------------------------------------------- lock lifecycle

async function lockApp() {
  if (persistTimer) await persist();
  store.lock();
  data = null;
  if (dialog.open) dialog.close();
  showLock();
}

document.addEventListener('visibilitychange', () => {
  if (!store.isUnlocked()) return;
  if (document.hidden) {
    hiddenAt = Date.now();
    if (persistTimer) persist();
  }
  else if (hiddenAt && Date.now() - hiddenAt >= Math.max(5000, (data?.settings.autoLockMin ?? 2) * 60000)) lockApp();
});

nav.addEventListener('click', (e) => {
  const b = e.target.closest('[data-route]');
  if (b) go(b.dataset.route);
});
app.addEventListener('click', (e) => {
  const b = e.target.closest('[data-route]');
  if (b && !b.closest('nav')) go(b.dataset.route);
});
let resizeT;
window.addEventListener('resize', () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => store.isUnlocked() && route === 'dashboard' && render(), 200);
});

boot();
