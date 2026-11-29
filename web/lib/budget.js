// Veckobudget – samma uträkning som Albert_NO485_Veckobudget (Google-arket).
//
// Omsättning per vecka fördelas på kostnadsposter i procent, fasta månadskostnader
// läggs undan per vecka (försiktigt: månad ÷ 4, eller exakt: × 12 / 52), kortavgiften uppskattas och hela
// försäljningsmomsen reserveras. Faktiska kostnader (utfall) jämförs med
// budgeten; över- och underskott förs vidare per post till nästa vecka.
// Exempelveckor visas men förs inte vidare.
//
// Inga egna siffror ligger här – beloppen sparas i databasen via admin.

export const PERCENT_POSTS = [
  { key: 'goods', name: 'Varuinköp', vatKey: 'goods' },
  { key: 'fuel', name: 'Drivmedel', vatKey: 'fuel' },
  { key: 'staff', name: 'Personal, total kostnad', vatKey: null },
  { key: 'other', name: 'Övrig löpande drift', vatKey: 'other' },
];

export const DEFAULT_SETTINGS = Object.freeze({
  reportBasis: 'ex',          // kassarapportens belopp: 'ex' eller 'inkl' moms
  fixedWeeks: 'four',         // fasta kostnader per vecka: 'four' = månad / 4 (försiktigt), 'year' = månad × 12 / 52 (exakt över året)
  openDays: 5,
  cardShare: 0.95,
  avgCard: 300,
  startBalance: 0,
  pct: { goods: 0.30, fuel: 0.05, staff: 0.30, other: 0, buffer: 0.10 },
  purchaseVat: { goods: 0.06, fuel: 0.25, other: 0.25 },
  salesMix: [
    { name: 'Hämtmat', share: 0.5, rate: 0.06 },
    { name: 'Servering på plats', share: 0.5, rate: 0.12 },
    { name: 'Försäljning med 25 % moms', share: 0, rate: 0.25 },
  ],
  cardMix: [
    { name: 'Debitkort inom SEPA', share: 0.85, rate: 0, fee: 0 },
    { name: 'Kreditkort inom SEPA', share: 0.10, rate: 0, fee: 0 },
    { name: 'Företagskort / internationella', share: 0.05, rate: 0, fee: 0 },
  ],
  cardFeeVat: 0,
  bufferRules: 'Bufferten är en reserv för oväntade och nödvändiga kostnader som inte ryms i veckans budget. Den får användas till: reparation eller service av ugn, maskiner och lokal; akuta inköp när en post gått över budget och inte kan täckas genom omfördelning; oförutsedda avgifter och räkningar. Den får inte användas till privata uttag, löpande kostnader som har en egen post, eller inköp som kan vänta till nästa vecka. Skriv alltid datum och vad pengarna gick till.',
  fixed: [
    { key: 'rent', name: 'Hyra, el och vatten', amount: null, basis: 'inkl', vat: 0.25 },
    { key: 'wood', name: 'Ved', amount: null, basis: 'inkl', vat: 0.25 },
    { key: 'pos', name: 'Kassa och terminal', amount: null, basis: 'exkl', vat: 0.25 },
    { key: 'phone', name: 'Telefon och växel', amount: null, basis: 'exkl', vat: 0.25 },
    { key: 'accounting', name: 'Bokföring', amount: null, basis: 'exkl', vat: 0.25 },
    { key: 'bank', name: 'Bank', amount: null, basis: 'inkl', vat: 0 },
    { key: 'other_fixed', name: 'Övriga fasta kostnader', amount: null, basis: 'inkl', vat: 0.25 },
    { key: 'tax', name: 'Preliminärskatt', amount: null, basis: 'inkl', vat: 0 },
  ],
});

export class BudgetError extends Error { constructor(message) { super(message); this.status = 400; } }

const isNum = v => typeof v === 'number' && Number.isFinite(v);
function num(v, min, max, message, { nullable = false, fallback } = {}) {
  if (v === undefined) { if (fallback !== undefined) return fallback; if (nullable) return null; throw new BudgetError(message); }
  if (v === null || v === '') { if (nullable) return null; if (fallback !== undefined) return fallback; throw new BudgetError(message); }
  const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v;
  if (!isNum(n) || n < min || n > max) throw new BudgetError(message);
  return Math.round(n * 1e6) / 1e6;
}
function text(v, max, fallback = '') { return typeof v === 'string' ? v.trim().slice(0, max) : fallback; }
const pct = (v, label, fallback) => num(v, 0, 1, 'Ogiltig procentsats för ' + label + '.', { fallback });

/** Omfördelningar: [{ from, to, amount }], to = postnyckel eller 'free' (fritt saldo). */
export function normalizeTransfers(list) {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list) || list.length > 30) throw new BudgetError('Ogiltiga omfördelningar.');
  return list.map(t => {
    const from = String(t?.from || ''), to = String(t?.to || '');
    if (!/^[a-z0-9_]{1,40}$/.test(from) || !/^[a-z0-9_]{1,40}$/.test(to) || from === to || from === 'free') throw new BudgetError('Ogiltig omfördelning.');
    const amt = num(t?.amount, 0.01, 100000000, 'Beloppet att flytta måste vara större än 0.');
    return { from, to, amount: Math.round(amt * 100) / 100 };
  });
}

/** Engångskostnader för en vecka: [{ id, name, amount (inkl moms), vat (0, 0.06, 0.12 eller 0.25) }]. */
export function normalizeOneOffs(list) {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list) || list.length > 20) throw new BudgetError('Högst 20 engångskostnader per vecka.');
  const ids = new Set();
  return list.map(o => {
    const id = String(o?.id || ''), name = text(o?.name, 80), vat = Number(o?.vat ?? 0.25);
    if (!/^[a-z0-9]{1,12}$/.test(id) || ids.has(id)) throw new BudgetError('Ogiltig engångskostnad.');
    ids.add(id);
    if (name.length < 2) throw new BudgetError('Skriv vad engångskostnaden gäller.');
    if (![0, 0.06, 0.12, 0.25].includes(vat)) throw new BudgetError('Ogiltig moms på engångskostnaden.');
    const amt = num(o?.amount, 0.01, 100000000, 'Engångskostnaden måste vara större än 0.');
    return { id, name, amount: Math.round(amt * 100) / 100, vat };
  });
}

/** Koppling till ett verifikat i Fortnox: { series, number, year, date, text, total }. */
export function normalizeVoucherRef(v) {
  if (v === null || v === undefined) return null;
  const series = String(v?.series || ''), number = Number(v?.number), year = Number(v?.year);
  if (!/^[A-Za-z0-9]{1,5}$/.test(series) || !Number.isInteger(number) || number < 1 || !Number.isInteger(year) || year < 1) throw new BudgetError('Ogiltigt verifikat.');
  const date = isoDate.test(String(v?.date || '')) ? v.date : null;
  const total = v?.total === null || v?.total === undefined ? null : num(v.total, -100000000, 100000000, 'Ogiltigt belopp på verifikatet.');
  return { series, number, year, date, text: text(v?.text, 100), total };
}

/** Uttag ur bufferten: [{ date, amount, to, note }], to = postnyckel eller 'free'. Datum måste ligga i veckan. */
export function normalizeBufferUses(list, weekStart) {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list) || list.length > 30) throw new BudgetError('Ogiltiga uttag ur bufferten.');
  const start = Date.parse(weekStart + 'T00:00:00Z');
  return list.map(u => {
    const date = String(u?.date || ''), to = String(u?.to || 'free'), note = text(u?.note, 200);
    const day = Date.parse(date + 'T00:00:00Z');
    if (!isoDate.test(date) || Number.isNaN(day)) throw new BudgetError('Ange ett giltigt datum för uttaget ur bufferten.');
    if (day < start || day > start + 6 * 864e5) throw new BudgetError('Datumet för uttaget ska ligga i den valda veckan.');
    if (!/^[a-z0-9_]{1,40}$/.test(to) || to === 'buffer') throw new BudgetError('Ogiltigt mål för uttaget ur bufferten.');
    if (note.length < 3) throw new BudgetError('Beskriv vad pengarna ur bufferten användes till.');
    const amt = num(u?.amount, 0.01, 100000000, 'Beloppet ur bufferten måste vara större än 0.');
    const out = { date, amount: Math.round(amt * 100) / 100, to, note };
    const voucher = normalizeVoucherRef(u?.voucher);
    if (voucher) out.voucher = voucher;
    return out;
  });
}

/** Tvättar och kontrollerar inställningar. Saknade fält får standardvärden. */
export function normalizeSettings(input) {
  const s = input && typeof input === 'object' ? input : {};
  const d = DEFAULT_SETTINGS;
  const out = {
    reportBasis: s.reportBasis === 'inkl' ? 'inkl' : 'ex',
    fixedWeeks: s.fixedWeeks === 'year' ? 'year' : 'four',
    openDays: num(s.openDays, 1, 7, 'Öppetdagar ska vara 1–7.', { fallback: d.openDays }),
    cardShare: pct(s.cardShare, 'kortbetalning', d.cardShare),
    avgCard: num(s.avgCard, 1, 100000, 'Ogiltigt snitt per kortköp.', { fallback: d.avgCard }),
    startBalance: num(s.startBalance, -100000000, 100000000, 'Ogiltigt startsaldo.', { fallback: 0 }),
    pct: {}, purchaseVat: {},
    cardFeeVat: pct(s.cardFeeVat, 'moms på kortavgift', d.cardFeeVat),
    bufferRules: typeof s.bufferRules === 'string' && s.bufferRules.trim() ? s.bufferRules.trim().slice(0, 1500) : d.bufferRules,
  };
  for (const k of ['goods', 'fuel', 'staff', 'other', 'buffer']) out.pct[k] = pct(s.pct?.[k], k, d.pct[k]);
  for (const k of ['goods', 'fuel', 'other']) out.purchaseVat[k] = pct(s.purchaseVat?.[k], 'inköpsmoms', d.purchaseVat[k]);
  const list = (arr, def, max, map) => {
    const src = Array.isArray(arr) ? arr : def;
    if (src.length > max) throw new BudgetError('För många rader.');
    return src.map(map);
  };
  out.salesMix = list(s.salesMix, d.salesMix, 6, (r, i) => ({ name: text(r?.name, 60, 'Försäljning ' + (i + 1)) || 'Försäljning ' + (i + 1), share: pct(r?.share, 'försäljningsmix', 0), rate: pct(r?.rate, 'momssats', 0) }));
  out.cardMix = list(s.cardMix, d.cardMix, 6, (r, i) => ({ name: text(r?.name, 60, 'Korttyp ' + (i + 1)) || 'Korttyp ' + (i + 1), share: pct(r?.share, 'kortmix', 0), rate: pct(r?.rate, 'kortavgift', 0), fee: num(r?.fee, 0, 100, 'Ogiltig avgift per kortköp.', { fallback: 0 }) }));
  const keys = new Set();
  out.fixed = list(s.fixed, d.fixed, 30, (r, i) => {
    let key = text(r?.key, 40).replace(/[^a-z0-9_]/gi, '').toLowerCase() || 'custom_' + (i + 1);
    while (keys.has(key) || PERCENT_POSTS.some(p => p.key === key) || ['card', 'buffer', 'vat'].includes(key)) key += '_x';
    keys.add(key);
    const name = text(r?.name, 60);
    if (name.length < 2) throw new BudgetError('Skriv ett namn på varje fast kostnad.');
    return { key, name, amount: num(r?.amount, 0, 10000000, 'Ogiltigt belopp för ' + name + '.', { nullable: true }), basis: r?.basis === 'exkl' ? 'exkl' : 'inkl', vat: pct(r?.vat, name, 0.25) };
  });
  return out;
}

const isoDate = /^\d{4}-\d{2}-\d{2}$/;
/** Tvättar en vecka från formuläret. */
export function normalizeWeek(w, settings) {
  if (!w || typeof w !== 'object') throw new BudgetError('Ingen vecka att spara.');
  if (!isoDate.test(w.weekStart || '')) throw new BudgetError('Välj en giltig vecka.');
  const day = new Date(w.weekStart + 'T12:00:00Z');
  if (Number.isNaN(day.getTime()) || day.getUTCDay() !== 1) throw new BudgetError('Veckan ska börja på en måndag.');
  const amount = (v, label) => num(v, 0, 100000000, 'Ogiltigt belopp: ' + label + '.', { nullable: true });
  const oneOffs = normalizeOneOffs(w.oneOffs);
  const keys = new Set(['goods', 'fuel', 'staff', 'other', 'card', ...settings.fixed.map(f => f.key), ...oneOffs.map(o => 'once_' + o.id)]);
  const actuals = {};
  for (const [k, v] of Object.entries(w.actuals && typeof w.actuals === 'object' ? w.actuals : {})) {
    if (!keys.has(k)) continue;
    const n = amount(v, 'utfall');
    if (n !== null) actuals[k] = n;
  }
  return {
    weekStart: w.weekStart,
    kind: w.kind === 'example' ? 'example' : 'actual',
    revenue: amount(w.revenue, 'omsättning'),
    salesVat: amount(w.salesVat, 'moms'),
    cardAmount: amount(w.cardAmount, 'kortbelopp'),
    cardCount: w.cardCount === null || w.cardCount === undefined || w.cardCount === '' ? null : Math.round(num(w.cardCount, 0, 1000000, 'Ogiltigt antal kortköp.')),
    tips: amount(w.tips, 'dricks'),
    oneOffs,
    transfers: normalizeTransfers(w.transfers),
    bufferUses: normalizeBufferUses(w.bufferUses, w.weekStart),
    note: text(w.note, 300),
    actuals,
  };
}

export function isoWeek(dateText) {
  const d = new Date(dateText + 'T12:00:00Z');
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d - firstThursday) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
}

const r2 = n => Math.round(n * 100) / 100;

/** Fasta kostnader: belopp att betala per månad och per vecka. */
export function fixedCosts(settings) {
  // Försiktigt: hela månadsbeloppet finns undanlagt efter 4 veckor. Exakt: månad × 12 / 52.
  const perMonth = settings.fixedWeeks === 'year' ? 52 / 12 : 4;
  return settings.fixed.map(f => {
    if (f.amount === null) return { ...f, monthly: null, weekly: null, weeklyEx: null, missing: true };
    const monthly = f.basis === 'inkl' ? f.amount : f.amount * (1 + f.vat);
    const weekly = monthly / perMonth;
    return { ...f, monthly: r2(monthly), weekly, weeklyEx: weekly / (1 + f.vat), missing: false };
  });
}

/**
 * Räknar fram alla veckor i datumordning.
 * received: { 'YYYY-MM-DD' (måndag): kronor ex moms } – mottagna leveranser i admin.
 */
export function computeBudget(settingsInput, weeksInput, received = {}) {
  const s = normalizeSettings(settingsInput);
  const mixRate = s.salesMix.reduce((n, m) => n + m.share * m.rate, 0);
  const cardRate = s.cardMix.reduce((n, m) => n + m.share * m.rate, 0);
  const cardFee = s.cardMix.reduce((n, m) => n + m.share * m.fee, 0);
  const fixed = fixedCosts(s);
  const warnings = [];
  const pctSum = ['goods', 'fuel', 'staff', 'other', 'buffer'].reduce((n, k) => n + s.pct[k], 0);
  if (Math.abs(s.salesMix.reduce((n, m) => n + m.share, 0) - 1) > 0.001) warnings.push('Försäljningsmixen summerar inte till 100 %.');
  if (Math.abs(s.cardMix.reduce((n, m) => n + m.share, 0) - 1) > 0.001) warnings.push('Kortmixen summerar inte till 100 %.');
  const missing = fixed.filter(f => f.missing).map(f => f.name);
  if (missing.length) warnings.push('Belopp saknas för ' + missing.join(', ') + '. Skriv 0 om posten inte kostar något.');

  const carry = {};
  let balance = s.startBalance;
  let bufferPot = 0; // sparad buffert: veckornas avsättningar minus uttag
  const weeks = [...weeksInput].sort((a, b) => a.weekStart.localeCompare(b.weekStart)).map(w => {
    const base = { ...w, input: { revenue: w.revenue ?? null, salesVat: w.salesVat ?? null, cardAmount: w.cardAmount ?? null, cardCount: w.cardCount ?? null, tips: w.tips ?? null }, week: isoWeek(w.weekStart), received: received[w.weekStart] ?? null, balanceIn: r2(balance) };
    if (w.revenue === null || w.revenue === undefined) {
      return { ...base, computed: false, status: 'Fyll i omsättning', balanceOut: r2(balance), free: r2(balance - positivePots(carry)), bufferIn: r2(bufferPot), bufferOut: r2(bufferPot), bufferUses: [] };
    }
    let revEx, salesVat;
    if (s.reportBasis === 'inkl') {
      salesVat = w.salesVat ?? w.revenue - w.revenue / (1 + mixRate);
      revEx = w.revenue - salesVat;
    } else {
      revEx = w.revenue;
      salesVat = w.salesVat ?? revEx * mixRate;
    }
    const salesInkl = revEx + salesVat;
    const cardAmount = w.cardAmount ?? salesInkl * s.cardShare;
    const cardCount = w.cardCount ?? Math.round(cardAmount / s.avgCard);
    const posts = [];
    for (const p of PERCENT_POSTS) {
      const ex = revEx * s.pct[p.key];
      const vat = p.vatKey ? ex * s.purchaseVat[p.vatKey] : 0;
      posts.push({ key: p.key, name: p.name, basis: Math.round(s.pct[p.key] * 1000) / 10 + ' %', ex, vat, budget: ex + vat });
    }
    for (const f of fixed) posts.push({ key: f.key, name: f.name, basis: f.missing ? 'Belopp saknas' : 'Månadsbelopp', ex: f.weeklyEx ?? 0, vat: f.missing ? 0 : f.weekly - f.weeklyEx, budget: f.weekly ?? 0, missing: f.missing });
    const feeEx = cardAmount * cardRate + cardCount * cardFee;
    posts.push({ key: 'card', name: 'Kortavgift, uppskattad', basis: 'Kortmix', ex: feeEx, vat: feeEx * s.cardFeeVat, budget: feeEx * (1 + s.cardFeeVat) });
    // Engångskostnader gäller bara den här veckan. Pengar kvar förs inte vidare som en egen post utan går till fritt saldo.
    for (const o of w.oneOffs || []) {
      const ex = o.amount / (1 + o.vat);
      posts.push({ key: 'once_' + o.id, name: o.name, basis: 'Engångskostnad', ex, vat: o.amount - ex, budget: o.amount, oneOff: true });
    }
    const example = w.kind === 'example';
    let used = 0;
    for (const p of posts) {
      p.actual = w.actuals?.[p.key] ?? null;
      p.in = example || p.oneOff ? 0 : carry[p.key] || 0;
      p.available = p.in + p.budget;
      if (p.actual === null) { p.out = p.in; p.status = 'Utfall saknas'; used += p.budget; }
      else { p.out = p.available - p.actual; p.status = p.out >= 0 ? 'Inom budget' : 'Över budget'; used += p.actual; }
    }
    // Omfördelning: överskott i en post flyttas till en annan post eller till fritt saldo.
    // Man kan bara flytta det som faktiskt finns kvar i posten (inte mer än överskottet).
    const transfers = [];
    for (const t of w.transfers || []) {
      const from = posts.find(p => p.key === t.from), to = t.to === 'free' ? null : posts.find(p => p.key === t.to);
      if (!from || (t.to !== 'free' && !to)) continue;
      const amount = Math.min(t.amount, Math.max(0, from.out));
      if (amount <= 0) continue;
      from.out -= amount; from.moved = (from.moved || 0) - amount;
      if (to) { to.out += amount; to.moved = (to.moved || 0) + amount; }
      transfers.push({ from: t.from, to: t.to, amount: r2(amount), requested: t.amount });
    }
    for (const p of posts) {
      if (p.moved && p.actual !== null) p.status = p.out >= 0 ? (p.moved > 0 ? 'Täckt genom omfördelning' : 'Inom budget') : 'Över budget';
      if (!example) carry[p.key] = p.out;
    }
    const buffer = revEx * s.pct.buffer;
    // Uttag ur bufferten: pengar ur den sparade bufferten täcker en post som gått över, eller går till fritt saldo.
    // Man kan inte ta ut mer än som finns sparat (inklusive veckans avsättning).
    const bufferIn = bufferPot;
    let pot = bufferIn + buffer, bufferUsed = 0;
    const bufferUses = [];
    for (const u of example ? [] : w.bufferUses || []) {
      const to = u.to === 'free' ? null : posts.find(p => p.key === u.to);
      if (u.to !== 'free' && !to) continue;
      const amount = Math.min(u.amount, Math.max(0, pot));
      if (amount <= 0) continue;
      pot -= amount; bufferUsed += amount;
      if (to) { to.out += amount; to.moved = (to.moved || 0) + amount; carry[to.key] = to.out; if (to.actual !== null) to.status = to.out >= 0 ? 'Täckt med buffert' : 'Över budget'; }
      bufferUses.push({ date: u.date, to: u.to, note: u.note, voucher: u.voucher || null, amount: r2(amount), requested: u.amount });
    }
    if (!example) bufferPot = pot;
    for (const p of posts) if (p.oneOff) delete carry[p.key];
    // Dricks är inte restaurangens pengar: den kommer in (oftast via kort) och ska betalas ut till personalen.
    // Den sätts undan och påverkar varken budgeten eller saldot.
    const tips = w.tips ?? 0;
    const reserve = posts.reduce((n, p) => n + p.budget, 0) + buffer + salesVat;
    const left = salesInkl - reserve;
    const plusMinus = salesInkl - used - buffer - salesVat;
    const balanceOut = example ? balance : balance + plusMinus + bufferUsed;
    if (!example) balance = balanceOut;
    const goodsActual = w.actuals?.goods;
    const round = p => ({ ...p, ex: r2(p.ex), vat: r2(p.vat), budget: r2(p.budget), in: r2(p.in), available: r2(p.available), out: r2(p.out), moved: p.moved ? r2(p.moved) : 0 });
    return {
      ...base, computed: true,
      status: example ? 'Exempel, förs inte vidare' : posts.some(p => p.actual === null) ? 'Utfall saknas för vissa poster' : 'Klar',
      revenueEx: r2(revEx), salesVat: r2(salesVat), salesInkl: r2(salesInkl),
      perOpenDay: r2(revEx / s.openDays), cardAmount: r2(cardAmount), cardCount,
      posts: posts.map(round), transfers, buffer: r2(buffer),
      bufferIn: r2(bufferIn), bufferUsed: r2(bufferUsed), bufferOut: r2(example ? bufferIn : pot), bufferUses, vatReserve: r2(salesVat), tips: r2(tips),
      purchaseVat: r2(posts.reduce((n, p) => n + (p.key === 'staff' ? 0 : p.vat), 0)),
      reserve: r2(reserve), left: r2(left), plusMinus: r2(plusMinus),
      // result: veckans resultat där bufferten räknas som sparande, inte kostnad.
      // change: hur mycket saldot ändras (plus/minus efter att uttag ur bufferten räknats tillbaka).
      result: r2(plusMinus + buffer), change: r2(plusMinus + (example ? 0 : bufferUsed)),
      goodsPct: goodsActual === undefined || !revEx ? null : r2(goodsActual / (1 + s.purchaseVat.goods) / revEx * 100),
      balanceOut: r2(balanceOut), free: r2(balanceOut - positivePots(carry)),
    };
  });
  return { settings: s, fixed: fixed.map(f => ({ ...f, weekly: f.weekly === null ? null : r2(f.weekly), weeklyEx: f.weeklyEx === null ? null : r2(f.weeklyEx) })), mixRate: r2(mixRate * 10000) / 10000, pctSum: r2(pctSum * 10000) / 10000, warnings, weeks };
}

function positivePots(carry) { return Object.values(carry).reduce((n, v) => n + (v > 0 ? v : 0), 0); }
