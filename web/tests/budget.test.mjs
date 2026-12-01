import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';
import { computeBudget, isoWeek, normalizeTransfers, normalizeBufferUses, normalizeOneOffs } from '../lib/budget.js';

// Påhittade siffror – inga riktiga belopp i koden.
const settings = {
  pct: { goods: 0.25, fuel: 0.04, staff: 0.30, other: 0.02, buffer: 0.10 },
  purchaseVat: { goods: 0.06, fuel: 0.25, other: 0.25 },
  salesMix: [{ name: 'Hämtmat', share: 0.4, rate: 0.06 }, { name: 'På plats', share: 0.6, rate: 0.12 }],
  cardMix: [{ name: 'Debit', share: 1, rate: 0.002, fee: 0.2 }],
  cardShare: 0.9, avgCard: 250, startBalance: 1000,
  fixed: [
    { key: 'rent', name: 'Hyra', amount: 13000, basis: 'inkl', vat: 0.25 },
    { key: 'phone', name: 'Telefon', amount: 400, basis: 'exkl', vat: 0.25 },
  ],
};

test('uträkningen följer arkets regler', () => {
  const r = computeBudget({ ...settings, fixedWeeks: 'year' }, [
    { weekStart: '2026-10-05', kind: 'actual', revenue: 40000, actuals: {} },
    { weekStart: '2026-10-12', kind: 'actual', revenue: 30000, actuals: { goods: 7000, rent: 3000 } },
    { weekStart: '2026-09-28', kind: 'example', revenue: 99999, actuals: {} },
  ]);
  const [ex, w1, w2] = r.weeks;
  assert.equal(ex.kind, 'example'); assert.equal(ex.balanceOut, 1000); // exempel förs inte vidare
  // Moms: 40 000 × (0,4×6 % + 0,6×12 %) = 3 840
  assert.equal(w1.salesVat, 3840); assert.equal(w1.salesInkl, 43840);
  const post = (w, k) => w.posts.find(p => p.key === k);
  assert.equal(post(w1, 'goods').budget, 10600);           // 40 000 × 25 % × 1,06
  assert.equal(post(w1, 'staff').budget, 12000);
  assert.equal(post(w1, 'rent').budget, 3000);             // 13 000 × 12 / 52
  assert.equal(post(w1, 'phone').budget, 115.38);          // 400 × 1,25 × 12 / 52
  assert.equal(w1.cardAmount, 39456); assert.equal(w1.cardCount, 158);
  assert.equal(post(w1, 'card').budget, Math.round((39456 * 0.002 + 158 * 0.2) * 100) / 100);
  assert.equal(w1.left, Math.round((w1.salesInkl - w1.reserve) * 100) / 100);
  assert.equal(w1.plusMinus, w1.left);                     // inget utfall = budget används
  assert.equal(w1.balanceOut, Math.round((1000 + w1.left) * 100) / 100);
  // Vecka 2: varuinköp 7 000 mot 7 950 budget → 950 kvar i potten
  assert.equal(post(w2, 'goods').budget, 7950);
  assert.equal(post(w2, 'goods').out, 950); assert.equal(post(w2, 'goods').status, 'Inom budget');
  assert.equal(post(w2, 'rent').out, 0);
  assert.equal(w2.goodsPct, Math.round(7000 / 1.06 / 30000 * 10000) / 100);
  assert.equal(w2.plusMinus, Math.round((w2.left + 950) * 100) / 100);
  assert.equal(w2.free, Math.round((w2.balanceOut - 950) * 100) / 100); // plus i potten räknas bort
  assert.equal(isoWeek('2026-10-05'), 41);
});

let t, owner, staff;
before(async () => {
  t = setup();
  t.auth.addUser('albert@albertno485.com', 'hemligt-losen-1', 'Albert');
  owner = t.auth.tokenFor('albert@albertno485.com');
  await t.call('GET', '/api/admin/day', undefined, { token: owner });
  await t.call('POST', '/api/admin/staff', { action: 'create', name: 'Marco', email: 'marco@example.se', role: 'staff', password: 'tillfalligt-123' }, { token: owner });
  staff = t.auth.tokenFor('marco@example.se');
});
after(() => t.close());

test('admin sparar inställningar och veckor, personal har inte åtkomst', async () => {
  assert.equal((await t.call('GET', '/api/admin/budget', undefined, { token: staff })).status, 403);
  const empty = await t.call('GET', '/api/admin/budget', undefined, { token: owner });
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.equal(empty.body.weeks.length, 0);
  assert.ok(empty.body.warnings.some(w => w.includes('Belopp saknas')));

  const saved = await t.call('POST', '/api/admin/budget', { action: 'save_settings', settings }, { token: owner });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.settings.fixed.length, 2);

  const bad = await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-10-06', revenue: 1 } }, { token: owner });
  assert.equal(bad.status, 400);
  const week = await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-10-05', revenue: 40000, actuals: { goods: 9000, okand: 5 } } }, { token: owner });
  assert.equal(week.status, 200, JSON.stringify(week.body));
  assert.deepEqual(week.body.weeks[0].actuals, { goods: 9000 });
  assert.equal(week.body.weeks[0].salesInkl, 43840);
  // Samma vecka sparas om, inget dubbleras
  const again = await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-10-05', revenue: 41000, actuals: {} } }, { token: owner });
  assert.equal(again.body.weeks.length, 1); assert.equal(again.body.weeks[0].revenue, 41000);
  assert.equal((await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-10-12', revenue: 5 } }, { token: staff })).status, 403);
});

test('dricks sätts undan och påverkar inte budgeten eller saldot', async () => {
  const without = await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-02', revenue: 26417.76, actuals: {} } }, { token: owner });
  const w0 = without.body.weeks.find(w => w.weekStart === '2026-11-02');
  const withTips = await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-02', revenue: 26417.76, tips: 1250.5, actuals: {} } }, { token: owner });
  assert.equal(withTips.status, 200, JSON.stringify(withTips.body));
  const w1 = withTips.body.weeks.find(w => w.weekStart === '2026-11-02');
  assert.equal(w1.tips, 1250.5);
  assert.equal(w1.input.tips, 1250.5);
  assert.equal(w1.left, w0.left);
  assert.equal(w1.balanceOut, w0.balanceOut);
  assert.equal((await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-02', revenue: 1000, tips: -5 } }, { token: owner })).status, 400);
});

test('fasta kostnader: försiktigt = månad / 4, exakt = månad × 12 / 52', () => {
  const four = computeBudget(settings, [{ weekStart: '2026-11-02', kind: 'actual', revenue: 30000, actuals: {} }]);
  const year = computeBudget({ ...settings, fixedWeeks: 'year' }, [{ weekStart: '2026-11-02', kind: 'actual', revenue: 30000, actuals: {} }]);
  const rent = r => r.weeks[0].posts.find(p => p.key === 'rent').budget;
  assert.equal(four.settings.fixedWeeks, 'four');          // standard är försiktigt
  assert.equal(rent(four), 3250);                           // 13 000 / 4
  assert.equal(rent(year), 3000);                           // 13 000 × 12 / 52
});

test('överskott kan flyttas till en annan post eller till fritt saldo', () => {
  const week = transfers => ({ weekStart: '2026-11-02', kind: 'actual', revenue: 30000, actuals: { fuel: 500, goods: 8700 }, transfers });
  const base = computeBudget(settings, [week([])]).weeks[0];
  const p = (w, k) => w.posts.find(x => x.key === k);
  const fuelLeft = p(base, 'fuel').out, goodsOver = -p(base, 'goods').out;
  assert.ok(fuelLeft > 0 && goodsOver > 0, 'drivmedel ska ha överskott och varuinköp gå över');
  // Flytta till varuinköp: varuinköp täcks, drivmedel minskar, saldot är detsamma
  const moved = computeBudget(settings, [week([{ from: 'fuel', to: 'goods', amount: goodsOver }])]).weeks[0];
  assert.equal(p(moved, 'goods').out, 0);
  assert.equal(p(moved, 'goods').status, 'Täckt genom omfördelning');
  assert.equal(p(moved, 'fuel').out, Math.round((fuelLeft - goodsOver) * 100) / 100);
  assert.equal(moved.balanceOut, base.balanceOut);
  // Flytta till fritt saldo: fritt saldo ökar lika mycket
  const free = computeBudget(settings, [week([{ from: 'fuel', to: 'free', amount: 100 }])]).weeks[0];
  assert.equal(Math.round((free.free - base.free) * 100) / 100, 100);
  // Man kan inte flytta mer än som finns kvar
  const tooMuch = computeBudget(settings, [week([{ from: 'fuel', to: 'free', amount: 999999 }])]).weeks[0];
  assert.equal(tooMuch.transfers[0].amount, fuelLeft);
  assert.equal(p(tooMuch, 'fuel').out, 0);
  assert.throws(() => normalizeTransfers([{ from: 'free', to: 'goods', amount: 5 }]));
  assert.throws(() => normalizeTransfers([{ from: 'fuel', to: 'fuel', amount: 5 }]));
});

test('omfördelningar sparas med veckan', async () => {
  const r = await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-09', revenue: 30000, actuals: { fuel: 500 }, transfers: [{ from: 'fuel', to: 'free', amount: 200 }] } }, { token: owner });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const w = r.body.weeks.find(x => x.weekStart === '2026-11-09');
  assert.deepEqual(w.transfers.map(x => [x.from, x.to, x.amount]), [['fuel', 'free', 200]]);
  assert.equal((await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-09', revenue: 30000, transfers: [{ from: 'fuel', to: 'free', amount: -5 }] } }, { token: owner })).status, 400);
});

test('bufferten sparas vecka för vecka och kan tas ut med datum och beskrivning', () => {
  const p = (w, k) => w.posts.find(x => x.key === k);
  const w1 = { weekStart: '2026-11-02', revenue: 30000, actuals: {} };
  const w2 = uses => ({ weekStart: '2026-11-09', revenue: 30000, actuals: { goods: 9500 }, bufferUses: uses });
  const base = computeBudget(settings, [w1, w2([])]).weeks;
  assert.equal(base[0].bufferIn, 0);
  assert.equal(base[0].bufferOut, base[0].buffer);
  assert.equal(base[1].bufferIn, base[0].buffer);
  const over = -p(base[1], 'goods').out;
  assert.ok(over > 0);
  // Täck varuinköp med bufferten: posten hamnar på 0, saldot ökar, bufferten minskar
  const used = computeBudget(settings, [w1, w2([{ date: '2026-11-11', to: 'goods', amount: over, note: 'Extra mjöl' }])]).weeks[1];
  assert.equal(p(used, 'goods').out, 0);
  assert.equal(p(used, 'goods').status, 'Täckt med buffert');
  assert.equal(used.bufferUsed, over);
  assert.equal(used.bufferOut, Math.round((base[1].bufferOut - over) * 100) / 100);
  assert.equal(Math.round((used.balanceOut - base[1].balanceOut) * 100) / 100, over);
  assert.equal(used.bufferUses[0].note, 'Extra mjöl');
  // Mer än som finns i bufferten går inte
  const tooMuch = computeBudget(settings, [w1, w2([{ date: '2026-11-11', to: 'free', amount: 9999999, note: 'Test' }])]).weeks[1];
  assert.equal(tooMuch.bufferOut, 0);
  assert.equal(tooMuch.bufferUsed, base[1].bufferOut);
  // Datum och beskrivning krävs
  assert.throws(() => normalizeBufferUses([{ date: '2026-11-20', to: 'free', amount: 5, note: 'Fel vecka' }], '2026-11-09'));
  assert.throws(() => normalizeBufferUses([{ date: '2026-11-10', to: 'free', amount: 5, note: '' }], '2026-11-09'));
  assert.throws(() => normalizeBufferUses([{ to: 'free', amount: 5, note: 'Utan datum' }], '2026-11-09'));
  assert.ok(computeBudget(settings, []).settings.bufferRules.length > 20);
});

test('uttag ur bufferten sparas med veckan', async () => {
  const r = await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-16', revenue: 30000, bufferUses: [{ date: '2026-11-18', to: 'free', amount: 100, note: 'Service av ugn' }] } }, { token: owner });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const w = r.body.weeks.find(x => x.weekStart === '2026-11-16');
  assert.deepEqual(w.bufferUses.map(x => [x.date, x.to, x.amount, x.note]), [['2026-11-18', 'free', 100, 'Service av ugn']]);
  assert.equal((await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-16', revenue: 30000, bufferUses: [{ date: '2026-11-18', to: 'free', amount: 100, note: '' }] } }, { token: owner })).status, 400);
});

test('engångskostnader gäller bara sin vecka och dras från resultatet', () => {
  const p = (w, k) => w.posts.find(x => x.key === k);
  const w1 = (oneOffs, actuals = {}) => ({ weekStart: '2026-11-02', revenue: 30000, actuals, oneOffs });
  const w2 = { weekStart: '2026-11-09', revenue: 30000, actuals: {} };
  const base = computeBudget(settings, [w1([]), w2]).weeks;
  const once = [{ id: 'a1', name: 'Ny pizzaspade', amount: 1250, vat: 0.25 }];
  const planned = computeBudget(settings, [w1(once), w2]).weeks;
  const row = p(planned[0], 'once_a1');
  assert.equal(row.name, 'Ny pizzaspade'); assert.equal(row.budget, 1250); assert.equal(row.ex, 1000); assert.equal(row.in, 0);
  assert.equal(Math.round((base[0].plusMinus - planned[0].plusMinus) * 100) / 100, 1250);
  assert.equal(p(planned[1], 'once_a1'), undefined, 'syns inte nästa vecka');
  // Billigare än tänkt: resten går till fritt saldo, inte till en pott nästa vecka
  const cheaper = computeBudget(settings, [w1(once, { once_a1: 1000 }), w2]).weeks;
  assert.equal(p(cheaper[0], 'once_a1').out, 250);
  assert.equal(Math.round((cheaper[0].free - planned[0].free) * 100) / 100, 250);
  assert.equal(cheaper[1].posts.some(x => x.key === 'once_a1'), false);
  // Dyrare: kan täckas med bufferten
  const dearer = computeBudget(settings, [w1(once, { once_a1: 1400 }), w2]).weeks[0];
  assert.equal(p(dearer, 'once_a1').out, -150);
  const covered = computeBudget(settings, [{ ...w1(once, { once_a1: 1400 }), bufferUses: [{ date: '2026-11-03', to: 'once_a1', amount: 150, note: 'Dyrare spade' }] }]).weeks[0];
  assert.equal(p(covered, 'once_a1').out, 0);
  assert.throws(() => normalizeOneOffs([{ id: 'a1', name: '', amount: 5 }]));
  assert.throws(() => normalizeOneOffs([{ id: 'a1', name: 'Test', amount: 5, vat: 0.2 }]));
  assert.throws(() => normalizeOneOffs([{ id: 'a1', name: 'Test', amount: 5 }, { id: 'a1', name: 'Test 2', amount: 5 }]));
});

test('engångskostnader sparas med veckan', async () => {
  const r = await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-23', revenue: 30000, oneOffs: [{ id: 'x1', name: 'Service av ugn', amount: 2500, vat: 0.25 }], actuals: { once_x1: 2400 } } }, { token: owner });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const w = r.body.weeks.find(x => x.weekStart === '2026-11-23');
  assert.deepEqual(w.oneOffs, [{ id: 'x1', name: 'Service av ugn', amount: 2500, vat: 0.25 }]);
  assert.equal(w.posts.find(x => x.key === 'once_x1').actual, 2400);
  assert.equal((await t.call('POST', '/api/admin/budget', { action: 'save_week', week: { weekStart: '2026-11-23', revenue: 30000, oneOffs: [{ id: 'x1', name: 'Fel', amount: 5, vat: 0.3 }] } }, { token: owner })).status, 400);
});

test('resultat räknar bufferten som sparande och plus/minus räknar tillbaka uttag', () => {
  const w = computeBudget(settings, [{ weekStart: '2026-11-02', revenue: 30000, actuals: {}, oneOffs: [{ id: 'j1', name: 'Julpynt', amount: 1000, vat: 0.25 }], bufferUses: [{ date: '2026-11-03', to: 'free', amount: 1000, note: 'Julpynt' }] }]).weeks[0];
  const r = n => Math.round(n * 100) / 100;
  assert.equal(w.result, r(w.plusMinus + w.buffer));
  assert.equal(w.change, r(w.plusMinus + w.bufferUsed));
  assert.equal(w.change, r(w.balanceOut - w.balanceIn));
});
