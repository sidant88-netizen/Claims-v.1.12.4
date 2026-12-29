'use strict';
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert');
const { buildPlan } = require('../src/core/importer');
const { AppDatabase } = require('../src/db/appDatabase');

const head = ['Название организации', 'Номер договора', 'КП', 'REST', 'итого пени'];
const load = (db, rows) => db.applyPlan(buildPlan([{ name: 'S', rows: [head, ...rows] }], { defaultSupplier: 'ГБУ' }), 'f.xlsx');
function setup() {
  const db = new AppDatabase(':memory:');
  load(db, [['А', '1', '1', 100, 1], ['Б', '2', '2', 200, 2]]);
  db.db.prepare("UPDATE import_batches SET imported_at='2026-01-01 00:00:00'").run();
  load(db, [['А', '1', '1', 100, 9], ['В', '3', '3', 500, 0], ['Г', '4', '4', 500, 0], ['Д', '5', '5', 500, 0]]);
  return db;
}

test('рост пеней не считается ростом долга; чужие договоры не искажают эффект', () => {
  const r = setup().analyticsCompare();
  assert.equal(r.coverage.scope, 'base');
  assert.equal(r.summary.counts.same, 1);
  assert.equal(r.summary.counts.repaid, 1);
  assert.equal(r.summary.counts.grew, 0);
  assert.equal(r.summary.delta.debt, -200);
});
test('вся база и расчёт с пенями доступны явно', () => {
  const r = setup().analyticsCompare({ scope: 'all', basis: 'total' });
  assert.equal(r.summary.counts.new, 3);
  assert.equal(r.summary.counts.grew, 1);
});
test('сводная учитывает погашенные договоры', () => {
  const r = setup().insightsPivot({}, { rows: ['trend'], measures: ['delta_debt'] });
  assert.deepStrictEqual(r.grandTotals, [-200]);
  assert.ok(r.rowKeys.includes('Погашен'));
});

test('разбивка по периодам не теряет оплаченные месяцы', () => {
  const db = new AppDatabase(':memory:');
  const h = ['Название организации', 'Номер договора', 'КП', 'PERIODS', 'REST'];
  const up = (rows) => db.applyPlan(buildPlan([{ name: 'S', rows: [h, ...rows] }], { defaultSupplier: 'ГБУ' }), 'f.xlsx');
  up([['А', '1', '1', '01.12.2025', 70], ['А', '1', '1', '01.01.2026', 30], ['Б', '2', '2', '01.12.2025', 50]]);
  db.db.prepare("UPDATE import_batches SET imported_at='2026-01-01 00:00:00'").run();
  up([['А', '1', '1', '01.01.2026', 30]]);
  for (const dim of ['period_year', 'period_month', 'age', 'district']) {
    assert.deepStrictEqual(db.insightsPivot({}, { rows: [dim], measures: ['delta_debt'] }).grandTotals, [-120], dim);
  }
});

test('сводка, поток, рейтинги и сводная показывают одно и то же снижение основного долга', () => {
  const db = setup();
  assert.equal(db.insightsFlow().net, -200);
  assert.equal(db.insightsOverview().movement.delta.debt, -200);
  assert.equal(db.insightsScorecard({}, 'supplier').rows.reduce((s, r) => s + r.delta, 0), -200);
  assert.equal(db.analyticsCompare().summary.delta.debt, -200);
});

test('поток долга не гасит оплату по одному договору долгом другого договора того же потребителя', () => {
  const db = new AppDatabase(':memory:');
  load(db, [['А', '1', '1', 100, 0]]);
  db.db.prepare("UPDATE import_batches SET imported_at='2026-01-01 00:00:00'").run();
  load(db, [['А', '2', '2', 30, 0]]);
  const all = db.insightsFlow({ scope: 'all' });
  assert.equal(all.collected, 100);
  assert.equal(all.net, -70);
  const base = db.insightsFlow({ scope: 'base' });
  assert.equal(base.net, -100);
  assert.deepStrictEqual(db.insightsPivot({}, { rows: ['district'], measures: ['delta_debt'], scope: 'base' }).grandTotals, [-100]);
});

test('аномалии не обрезаются: записи есть по каждому типу из счётчиков', () => {
  const db = new AppDatabase(':memory:');
  load(db, Array.from({ length: 450 }, (_, i) => [`К${i}`, String(i), String(i), 40000 + i, 0]));
  const r = db.insightsAnomalies();
  assert.ok(r.count > 400);
  assert.equal(r.items.length, r.count);
  for (const [type, n] of Object.entries(r.byType)) assert.equal(r.items.filter((x) => x.type === type).length, n);
});
