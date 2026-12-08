'use strict';
/* ============ ОТЧЁТЫ: финконтроль, дашборд, аналитика, журнал, напоминание, сводка, бэкап ============
   Перенос Code.gs: finance_, dashboard_ (monthStats_, receivables_), analytics_ (slices_, discipline_),
   tripLog_, journal_, reminder_, buildSummary_, backupNow_. */

const fs = require('fs');
const path = require('path');
const { db, kvGet, kvSet } = require('../../db');
const { AppError } = require('../apperror');
const { round2, str, EMAIL_RE } = require('../util');
const { todayStr, nowStr, addDays, endOfMonth, shiftMonth } = require('../dates');
const { loadCtx } = require('../ctx');
const { dueDate, workfnsFor } = require('../dto');
const { getSettings } = require('../settings');
const { cidOf } = require('../tenant');
const { log } = require('../journal');
const pad = n => (n < 10 ? '0' : '') + n;
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
const agg = (arr, sumFn) => { let sum = 0; arr.forEach(x => { sum += sumFn(x); }); return { count: arr.length, sum: round2(sum), ids: arr.map(x => x.t.id) }; };

/* Открытая дебиторка: рейсы вне «Черновик»/«Оплачен» с остатком > 0. over — дней просрочки (null — срок не определён). */
function openRecv(ctx, today) {
  const open = [];
  ctx.trips.forEach(t => {
    if (t.status === 'Черновик' || t.status === 'Оплачен') return;
    const paid = ctx.paid[t.id] || 0, bal = round2((Number(t.tariff) || 0) - paid);
    if (bal <= 0) return;
    const c = ctx.cm[t.client_id], due = dueDate(t, c, ctx.cid);
    open.push({ t: t, c: c, paid: paid, bal: bal, due: due, over: due ? daysBetween(due, today) : null });
  });
  return open;
}

/* ============================== ФИН. КОНТРОЛЬ ============================== */
function finance(p) {
  const ctx = loadCtx(cidOf(p)), today = todayStr(), ym = today.slice(0, 7);
  const open = openRecv(ctx, today);
  const bal = x => x.bal;
  const overdue = open.filter(x => x.over !== null && x.over > 0);
  const horizon = addDays(today, 7);
  const due7 = open.filter(x => x.due && x.due >= today && x.due <= horizon);
  const noDue = open.filter(x => !x.due);
  const undelivered = open.filter(x => x.t.docs_received_date && !x.t.docs_delivered_date);
  const partial = open.filter(x => x.paid > 0);
  const overpaid = ctx.trips.filter(t => t.status !== 'Черновик' && (ctx.paid[t.id] || 0) > (Number(t.tariff) || 0) + 0.005)
    .map(t => ({ t: t, bal: round2((ctx.paid[t.id] || 0) - (Number(t.tariff) || 0)) }));
  const odz = agg(open, bal), pdz = agg(overdue, bal);
  let receivedMonth = 0;
  ctx.payments.forEach(p => { if (p.date.slice(0, 7) === ym) receivedMonth += p.amount; });
  const buckets = [['1–7 дней', 1, 7], ['8–14 дней', 8, 14], ['15–30 дней', 15, 30], ['31–60 дней', 31, 60], ['Более 60 дней', 61, 99999]];
  const aging = buckets.map(b => Object.assign({ label: b[0] }, agg(overdue.filter(x => x.over >= b[1] && x.over <= b[2]), bal)));
  const calMap = {};
  open.forEach(x => { if (x.due && x.due >= today && x.due <= addDays(today, 13)) (calMap[x.due] = calMap[x.due] || []).push(x); });
  const calendar = Object.keys(calMap).sort().map(d => Object.assign({ date: d }, agg(calMap[d], bal)));
  const byClient = {};
  open.forEach(x => { const k = x.t.client_id || '—'; (byClient[k] = byClient[k] || []).push(x); });
  const debtors = Object.keys(byClient).map(k => {
    const arr = byClient[k], ov = arr.filter(x => x.over !== null && x.over > 0), a = agg(arr, bal);
    return { client: arr[0].c ? arr[0].c.name : '—', client_id: k, odz: a.sum, trips: arr.length, ids: a.ids,
      pdz: round2(ov.reduce((s, x) => s + x.bal, 0)), maxDays: ov.reduce((m, x) => Math.max(m, x.over), 0),
      share: odz.sum > 0 ? round2(a.sum / odz.sum * 100) : 0 };
  }).sort((a, b) => b.odz - a.odz);
  const row = x => ({ id: x.t.id, number: x.t.number, client: x.c ? x.c.name : '—', balance: x.bal, due: x.due });
  const overdueList = overdue.slice().sort((a, b) => b.over - a.over).slice(0, 30).map(x => Object.assign(row(x), { days: x.over }));
  const undeliveredList = undelivered.map(x => Object.assign(row(x), { received: x.t.docs_received_date, days: daysBetween(x.t.docs_received_date, today) }))
    .sort((a, b) => b.days - a.days).slice(0, 30);
  const receipts = [];
  for (let i = 5; i >= 0; i--) {
    const m = shiftMonth(ym, -i);
    receipts.push({ ym: m, sum: round2(ctx.payments.filter(p => p.date.slice(0, 7) === m).reduce((s, p) => s + p.amount, 0)) });
  }
  const tm = {};
  ctx.trips.forEach(t => { tm[t.id] = t; });
  const lastPayments = ctx.payments.slice().sort((a, b) => (a.date === b.date ? (a.created_at < b.created_at ? 1 : -1) : (a.date < b.date ? 1 : -1))).slice(0, 10)
    .map(p => { const t = tm[p.trip_id], c = t ? ctx.cm[t.client_id] : null; return { date: p.date, amount: p.amount, trip_id: p.trip_id, number: t ? t.number : null, client: c ? c.name : '—' }; });
  return { today: today, odz: odz, pdz: pdz, pdzPercent: odz.sum > 0 ? round2(pdz.sum / odz.sum * 100) : 0,
    due7: due7.length ? agg(due7, bal) : { count: 0, sum: 0, ids: [] }, noDue: agg(noDue, bal), undelivered: agg(undelivered, bal),
    partial: agg(partial, x => x.paid), partialBalance: round2(partial.reduce((s, x) => s + x.bal, 0)),
    overpaid: agg(overpaid, bal), receivedMonth: round2(receivedMonth),
    aging: aging, calendar: calendar, debtors: debtors.slice(0, 15), overdueList: overdueList, undeliveredList: undeliveredList,
    receipts: receipts, lastPayments: lastPayments };
}

/* ============================== МЕСЯЦ: план/факт ============================== */
function factOf(trips, ym, cut) {
  let count = 0, sum = 0;
  trips.forEach(t => {
    if (t.status !== 'Черновик' && t.load_date && t.load_date.slice(0, 7) === ym && t.load_date <= cut) { count++; sum += Number(t.tariff) || 0; }
  });
  return { count: count, sum: round2(sum) };
}

function monthStats(ctx, ym, today, plans) {
  const wf = workfnsFor(ctx.cid);
  const end = endOfMonth(ym), cut = today < end ? today : end;
  const fact = factOf(ctx.trips, ym, cut);
  const total = wf.workDays(ym), elapsed = wf.workDays(ym, cut), remaining = total - elapsed;
  const pipeline = { count: 0, sum: 0 };
  ctx.trips.forEach(t => {
    if (t.status !== 'Черновик' && t.load_date && t.load_date.slice(0, 7) === ym && t.load_date > cut) { pipeline.count++; pipeline.sum += Number(t.tariff) || 0; }
  });
  const plan = plans.filter(x => x.period === ym)[0] || null;
  const fc = v => cut === end ? v : (elapsed > 0 ? v / elapsed * total : 0);
  const prevYm = shiftMonth(ym, -12);
  const cutPrev = prevYm + '-' + pad(Math.min(Number(cut.slice(8)), Number(endOfMonth(prevYm).slice(8))));
  const prev = factOf(ctx.trips, prevYm, cutPrev);
  const pct = (a, b) => b > 0 ? round2((a - b) / b * 100) : null;
  const pm = shiftMonth(ym, -1), cutM = pm + '-' + pad(Math.min(Number(cut.slice(8)), Number(endOfMonth(pm).slice(8))));
  const momPrev = factOf(ctx.trips, pm, cutM);
  const doneToday = { count: 0, sum: 0 };
  ctx.trips.forEach(t => { if (t.status !== 'Черновик' && t.load_date === today && today.slice(0, 7) === ym) { doneToday.count++; doneToday.sum += Number(t.tariff) || 0; } });
  doneToday.sum = round2(doneToday.sum);
  const planCount = plan ? plan.plan_count : null, planSum = plan ? plan.plan_sum : null;
  return {
    ym: ym, cut: cut, workDays: total, workDaysElapsed: elapsed, workDaysLeft: remaining,
    plan: plan ? { count: planCount, sum: planSum } : null,
    fact: fact, pipeline: { count: pipeline.count, sum: round2(pipeline.sum) },
    forecast: { count: Math.round(fc(fact.count)), sum: round2(fc(fact.sum)) },
    norm: plan ? { count: round2(planCount / total), sum: round2(planSum / total) } : null,
    need: (plan && remaining > 0) ? { count: round2(Math.max(0, planCount - fact.count) / remaining), sum: round2(Math.max(0, planSum - fact.sum) / remaining) } : null,
    prev: prev, yoy: { count: pct(fact.count, prev.count), sum: pct(fact.sum, prev.sum) },
    momPrev: momPrev, mom: { count: pct(fact.count, momPrev.count), sum: pct(fact.sum, momPrev.sum) }, today: doneToday
  };
}

/* ОДЗ/ПДЗ по клиентам (аналог receivables_). */
function receivables(ctx, today) {
  let odz = 0, pdz = 0;
  const byClient = {}, overdue = [];
  ctx.trips.forEach(t => {
    if (t.status === 'Черновик' || t.status === 'Оплачен') return;
    const bal = round2((Number(t.tariff) || 0) - (ctx.paid[t.id] || 0));
    if (bal <= 0) return;
    const c = ctx.cm[t.client_id], due = dueDate(t, c, ctx.cid), isOver = !!due && due < today;
    const key = t.client_id || '—';
    const row = byClient[key] = byClient[key] || { client: c ? c.name : '—', odz: 0, pdz: 0, trips: 0 };
    row.odz += bal; row.trips++; odz += bal;
    if (isOver) { row.pdz += bal; pdz += bal; overdue.push({ id: t.id, number: t.number, client: row.client, balance: bal, due: due, days: daysBetween(due, today) }); }
  });
  const rows = Object.keys(byClient).map(k => { const r = byClient[k]; r.odz = round2(r.odz); r.pdz = round2(r.pdz); return r; }).sort((a, b) => b.odz - a.odz);
  overdue.sort((a, b) => b.days - a.days);
  return { odz: round2(odz), pdz: round2(pdz), percent: odz > 0 ? round2(pdz / odz * 100) : 0, byClient: rows, overdue: overdue.slice(0, 50), overdueIds: overdue.map(o => o.id) };
}

/* ============================== ДАШБОРД ============================== */
function dashboard(p) {
  const cid = cidOf(p);
  const ctx = loadCtx(cid), today = todayStr();
  const plans = db.prepare('SELECT * FROM plans WHERE company_id = ?').all(cid);
  const hist = db.prepare('SELECT * FROM trip_history WHERE company_id = ?').all(cid);
  const ids = fn => ctx.trips.filter(fn).map(t => t.id);
  const processedIds = {};
  hist.forEach(h => { if (h.from_status === 'Черновик' && h.at.slice(0, 10) === today) processedIds[h.trip_id] = true; });
  const exists = {}; ctx.trips.forEach(t => { exists[t.id] = true; });
  const tiles = {
    loadToday: ids(t => t.load_date === today),
    createdToday: ids(t => t.created_at.slice(0, 10) === today),
    processedToday: Object.keys(processedIds).filter(id => exists[id]),
    unloadToday: ids(t => t.unload_date === today && t.status !== 'Оплачен'),
    needDocs: ids(t => t.status === 'Оформлен' && (!t.assignment_no || !t.etrn_no))
  };
  const ar = receivables(ctx, today);
  const openTasks = db.prepare('SELECT * FROM tasks WHERE company_id = ?').all(cid).filter(x => x.status !== 'done' && (!x.trip_id || ctx.live[x.trip_id]));
  const tasks = { open: openTasks.length, today: openTasks.filter(x => x.due_date === today).length, overdue: openTasks.filter(x => x.due_date && x.due_date < today).length };
  return { today: today, tasks: tasks, tiles: tiles, month: monthStats(ctx, today.slice(0, 7), today, plans),
    ar: { odz: ar.odz, pdz: ar.pdz, percent: ar.percent, overdueIds: ar.overdueIds } };
}

/* ============================== АНАЛИТИКА ============================== */
function periodRange(ym, period, today) {
  const end = endOfMonth(ym), cap = today < end ? today : end;
  const start = period === 'month' ? ym + '-01' : period === '3m' ? shiftMonth(ym, -2) + '-01' : period === '12m' ? shiftMonth(ym, -11) + '-01' : '0000-01-01';
  return { start: start, end: cap };
}

function slices(ctx, ym, period, today) {
  const r = periodRange(ym, period, today);
  const sel = ctx.trips.filter(t => t.status !== 'Черновик' && t.load_date && t.load_date >= r.start && t.load_date <= r.end);
  let total = 0;
  sel.forEach(t => { total += Number(t.tariff) || 0; });
  const group = (keyFn, nameFn) => {
    const m = {};
    sel.forEach(t => {
      const k = keyFn(t), g = m[k] = m[k] || { name: nameFn(t), count: 0, sum: 0 };
      g.count++; g.sum += Number(t.tariff) || 0;
    });
    return Object.keys(m).map(k => {
      const g = m[k];
      return { name: g.name, count: g.count, sum: round2(g.sum), avg: round2(g.sum / g.count), share: total > 0 ? round2(g.sum / total * 100) : 0 };
    });
  };
  let from = r.start;
  if (period === 'all') from = sel.reduce((m, t) => (!m || t.load_date < m ? t.load_date : m), '') || r.end;
  const work = sel.length ? workfnsFor(ctx.cid).countWork(from, r.end) : 0;
  const clients = group(t => t.client_id, t => (ctx.cm[t.client_id] ? ctx.cm[t.client_id].name : '—')).sort((a, b) => b.sum - a.sum).slice(0, 10);
  const logists = group(t => t.category === 'Собственный' ? '__own' : (t.logist_id || '__none'),
    t => t.category === 'Собственный' ? 'Собственный транспорт' : (ctx.lm[t.logist_id] ? ctx.lm[t.logist_id].name : 'Не назначен'))
    .map(g => Object.assign(g, { perDay: work ? round2(g.count / work) : 0 })).sort((a, b) => b.count - a.count || b.sum - a.sum);
  const dirs = group(t => (t.from_city + '>' + t.to_city).toLowerCase().replace(/\s+/g, ' ').trim(), t => t.from_city.trim() + ' → ' + t.to_city.trim())
    .sort((a, b) => b.count - a.count || b.sum - a.sum).slice(0, 10);
  return { start: period === 'all' ? from : r.start, end: r.end, trips: sel.length, sum: round2(total), avgTariff: sel.length ? round2(total / sel.length) : 0,
    workDays: work, clients: clients, logists: logists, directions: dirs };
}

/* Платёжная дисциплина клиентов: фактическая просрочка и оценка A–D. */
function discipline(ctx, today) {
  const last = {};
  ctx.payments.forEach(p => { if (!last[p.trip_id] || p.date > last[p.trip_id]) last[p.trip_id] = p.date; });
  const by = {};
  ctx.trips.forEach(t => {
    if (t.status === 'Черновик') return;
    const c = ctx.cm[t.client_id]; if (!c) return;
    const due = dueDate(t, c); if (!due) return;
    const paid = ctx.paid[t.id] || 0, tariff = Number(t.tariff) || 0;
    let delay = null, open = false;
    if (tariff > 0 && paid >= tariff - 0.005 && last[t.id]) delay = Math.max(0, daysBetween(due, last[t.id]));
    else if (due < today) { delay = daysBetween(due, today); open = true; }
    if (delay === null) return;
    const g = by[c.id] = by[c.id] || { client: c.name, n: 0, onTime: 0, sum: 0, max: 0, openOverdue: 0 };
    g.n++; g.sum += delay; g.max = Math.max(g.max, delay);
    if (!open && delay === 0) g.onTime++;
    if (open) g.openOverdue++;
  });
  const rank = { A: 0, B: 1, C: 2, D: 3, '—': 4 };
  return Object.keys(by).map(k => {
    const g = by[k], onPct = g.n ? g.onTime / g.n * 100 : 0, avg = g.n ? g.sum / g.n : 0;
    let grade = '—';
    if (g.n >= 3) grade = (onPct >= 90 && avg <= 3) ? 'A' : (onPct >= 70 && avg <= 10) ? 'B' : (onPct >= 40 || avg <= 20) ? 'C' : 'D';
    return { client: g.client, n: g.n, onTimePct: round2(onPct), avgDelay: round2(avg), maxDelay: g.max, openOverdue: g.openOverdue, grade: grade };
  }).sort((a, b) => rank[a.grade] - rank[b.grade] || b.avgDelay - a.avgDelay);
}

function analytics(p) {
  const ctx = loadCtx(cidOf(p)), today = todayStr();
  const plans = db.prepare('SELECT * FROM plans WHERE company_id = ?').all(ctx.cid);
  const ym = /^\d{4}-\d{2}$/.test(str(p.ym)) ? p.ym : today.slice(0, 7);
  const period = ['month', '3m', '12m', 'all'].indexOf(p.period) >= 0 ? p.period : 'month';
  const year = [], y0 = ym.slice(0, 4);
  for (let i = 1; i <= 12; i++) {
    const m = monthStats(ctx, y0 + '-' + pad(i), today, plans);
    year.push({ ym: m.ym, plan: m.plan, fact: m.fact });
  }
  return { ym: ym, period: period, month: monthStats(ctx, ym, today, plans), year: year, ar: receivables(ctx, today),
    slices: slices(ctx, ym, period, today), discipline: discipline(ctx, today),
    formulas: [
      'Факт месяца — рейсы (кроме черновиков) с датой погрузки в этом месяце и не позже сегодняшнего дня; сумма — Σ тарифов.',
      'Рабочие дни — по календарю из «Настроек»: пн–пт, кроме нерабочих дат, плюс рабочие выходные (переносы). Дневная норма = план / рабочие дни месяца.',
      'Прогноз = факт / прошедшие рабочие дни × рабочие дни месяца (для завершённого месяца равен факту).',
      'Сравнение с прошлым годом (на дашборде) — тот же период прошлого года (по тот же день месяца). В «Аналитике» сравнение с прошлым месяцем — тот же период прошлого месяца (по тот же день).',
      'ОДЗ = Σ(тариф − оплачено) по рейсам вне статусов «Черновик» и «Оплачен».',
      'Срок оплаты = дата получения документов от перевозчика + отсрочка клиента; тип дней (календарные или рабочие по календарю) задаётся в карточке клиента. ПДЗ — часть ОДЗ с истёкшим сроком оплаты; рейсы без даты получения документов в ПДЗ не входят.',
      '% ОДЗ к ПДЗ = ПДЗ / ОДЗ × 100.',
      'Срезы (клиенты, логисты, направления) — рейсы кроме черновиков с датой погрузки в выбранном периоде, не позже сегодняшнего дня. Нагрузка логиста = рейсы / рабочие дни периода.',
      'Просрочка оплаты по рейсу: для оплаченного — дата последнего платежа минус срок оплаты (не меньше 0); для неоплаченного с истёкшим сроком — текущая просрочка. Учитываются рейсы со сроком оплаты.',
      'Оценка клиента: A — вовремя ≥ 90% и средняя просрочка ≤ 3 дн.; B — вовремя ≥ 70% и ≤ 10 дн.; C — вовремя ≥ 40% или ≤ 20 дн.; D — иначе. Меньше 3 рейсов в выборке — «Мало данных».'
    ] };
}

/* ============================== ЖУРНАЛ ИЗМЕНЕНИЙ (чтение) ============================== */
function logDto(x, nums) {
  return { at: x.at, actor: x.actor, entity: x.entity, action: x.action, field: x.field, old: x.old_value, nw: x.new_value,
    trip_id: x.trip_id, number: x.trip_id && nums[x.trip_id] ? nums[x.trip_id] : null };
}

function tripLog(p) {
  const cid = cidOf(p);
  const nums = {};
  db.prepare("SELECT id, number FROM trips WHERE company_id = ?").all(cid).forEach(t => { nums[t.id] = t.number; });
  return db.prepare('SELECT * FROM journal WHERE trip_id = ? AND company_id = ? ORDER BY at DESC, rowid DESC LIMIT 300').all(p.id, cid).map(x => logDto(x, nums));
}

/* ЭТАП 7: журнал с фильтрами {q, entity, actor, days, limit} -> {rows, actors, entities, total}.
   actors/entities — уникальные значения всей таблицы компании (для выпадающих фильтров),
   rows — отфильтрованные записи (limit 100..1000), total — всего записей у компании. */
function journal(p) {
  const cid = cidOf(p);
  const nums = {};
  db.prepare("SELECT id, number FROM trips WHERE company_id = ?").all(cid).forEach(t => { nums[t.id] = t.number; });
  const q = str(p.q).toLowerCase();
  const entityF = str(p.entity), actorF = str(p.actor);
  const days = Number(p.days) || 0;
  const limit = Math.min(Math.max(Number(p.limit) || 200, 100), 1000);
  const all = db.prepare('SELECT * FROM journal WHERE company_id = ? ORDER BY at DESC, rowid DESC').all(cid);
  const actors = {}, entities = {};
  all.forEach(x => { if (x.actor) actors[x.actor] = 1; if (x.entity) entities[x.entity] = 1; });
  const from = (function () {
    if (days <= 0) return '';
    const d = new Date(Date.now() - days * 86400000);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  })();
  const out = [];
  for (let i = 0; i < all.length; i++) {
    const d = logDto(all[i], nums);
    if (from && d.at < from) break; /* ORDER BY at DESC — дальше только более старые */
    if (entityF && d.entity !== entityF) continue;
    if (actorF && d.actor !== actorF) continue;
    if (q && [d.entity, d.action, d.field, d.old, d.nw, d.actor, d.number ? '№' + d.number : ''].join(' ').toLowerCase().indexOf(q) < 0) continue;
    if (out.length < limit) out.push(d);
  }
  return { rows: out, actors: Object.keys(actors).sort(), entities: Object.keys(entities).sort(), total: all.length };
}

/* ============================== НАПОМИНАНИЕ ОБ ОПЛАТЕ ============================== */
const fmtMoney = n => {
  const s = Math.abs(Math.round((Number(n) || 0) * 100) / 100).toFixed(2).split('.');
  return (n < 0 ? '-' : '') + s[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ',' + s[1] + ' ₽';
};
const fmtDate = d => d ? d.slice(8, 10) + '.' + d.slice(5, 7) + '.' + d.slice(0, 4) : '';

/* ---- Общий механизм письма-напоминания (используется «Напоминанием» по клиенту и «По неоплаченным») ---- */
function reminderText(items, today, cid) {
  let total = 0;
  const lines = items.map((x, i) => {
    total += x.bal;
    const t = x.t;
    const due = !x.due ? 'срок оплаты не определён' : x.over > 0 ? 'срок оплаты ' + fmtDate(x.due) + ', просрочка ' + x.over + ' дн.' : 'срок оплаты ' + fmtDate(x.due);
    return (i + 1) + '. Рейс №' + t.number + ', ' + t.from_city + ' → ' + t.to_city + ', погрузка ' + fmtDate(t.load_date) +
      (t.invoice_no ? ', счёт ' + t.invoice_no : '') + ': ' + due + ', к оплате ' + fmtMoney(x.bal);
  });
  const sig = getSettings(cid).signature || 'С уважением,';
  const body = 'Добрый день!\n\nНаправляем сведения о неоплаченных рейсах по состоянию на ' + fmtDate(today) + ':\n\n' + lines.join('\n') +
    '\n\nИтого к оплате: ' + fmtMoney(total) + '.\n\nПросим произвести оплату в ближайшее время. Если платёж уже отправлен, пожалуйста, пришлите платёжное поручение — мы сверим данные.\n\n' + sig;
  return { body: body, total: round2(total) };
}
const reminderMail = (c, txt) => ({ to: c.emails ? c.emails.split(';').filter(Boolean) : [],
  subject: 'Напоминание об оплате · ' + c.name + ' · ' + fmtMoney(txt.total), body: txt.body });

function reminder(p) {
  const cid = cidOf(p);
  const ctx = loadCtx(cid), today = todayStr();
  const c = ctx.cm[p.client_id];
  if (!c) throw new AppError('Клиент не найден.');
  const open = openRecv(ctx, today).filter(x => x.t.client_id === c.id);
  const items = open.filter(x => x.over !== null && x.over > 0);
  if (p.trip_id) { const one = open.filter(x => x.t.id === p.trip_id)[0]; if (one && items.indexOf(one) < 0) items.push(one); }
  if (!items.length) throw new AppError('У клиента «' + c.name + '» нет просроченных рейсов с неоплаченным остатком.');
  items.sort((a, b) => (b.over || 0) - (a.over || 0));
  const txt = reminderText(items, today, cid);
  const mail = reminderMail(c, txt);
  return { client: c.name, to: mail.to, subject: mail.subject, body: mail.body, total: txt.total, count: items.length };
}

/* ---- «По неоплаченным»: все неоплаченные рейсы, сгруппированные по клиентам ---- */
function unpaidDigest(p) {
  const cid = cidOf(p);
  const ctx = loadCtx(cid), today = todayStr();
  const by = new Map();
  openRecv(ctx, today).forEach(x => {
    if (!by.has(x.t.client_id)) by.set(x.t.client_id, { c: x.c, items: [] });
    by.get(x.t.client_id).items.push(x);
  });
  const clients = [];
  by.forEach(({ c, items }) => {
    items.sort((a, b) => (b.over || 0) - (a.over || 0));
    const txt = reminderText(items, today, cid), mail = reminderMail(c, txt);
    clients.push({ client_id: c.id, client: c.name, to: mail.to, subject: mail.subject, body: mail.body,
      total: txt.total, count: items.length, overdue: items.filter(x => x.over !== null && x.over > 0).length });
  });
  clients.sort((a, b) => b.total - a.total);
  return { today: today, clients: clients, total: round2(clients.reduce((s, x) => s + x.total, 0)) };
}

/* ============================== УТРЕННЯЯ СВОДКА ============================== */
const hx = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function buildSummary(cid) {
  const ctx = loadCtx(cid), today = todayStr();
  const loads = ctx.trips.filter(t => t.load_date === today).sort((a, b) => (a.load_time || '') < (b.load_time || '') ? -1 : 1);
  const tasks = db.prepare('SELECT * FROM tasks WHERE company_id = ?').all(cid).filter(x => x.status !== 'done' && x.due_date && x.due_date <= today && (!x.trip_id || ctx.live[x.trip_id]))
    .sort((a, b) => a.due_date < b.due_date ? -1 : 1);
  const num = {};
  ctx.trips.forEach(t => { num[t.id] = t.number; });
  const open = openRecv(ctx, today);
  const overdue = open.filter(x => x.over !== null && x.over > 0).sort((a, b) => b.over - a.over);
  const horizon = addDays(today, 7);
  const soon = open.filter(x => x.due && x.due >= today && x.due <= horizon).sort((a, b) => a.due < b.due ? -1 : 1);
  const sum = arr => round2(arr.reduce((s, x) => s + x.bal, 0));
  const cl = t => (ctx.cm[t.client_id] ? ctx.cm[t.client_id].name : '—');
  const T = [], H = [];
  const sec = (title, rows, htmlRows, empty) => {
    T.push('', title.toUpperCase());
    H.push('<h3 style="margin:22px 0 8px;font-size:15px;color:#0f172a">' + hx(title) + '</h3>');
    if (!rows.length) { T.push('  ' + empty); H.push('<p style="margin:0;color:#64748b">' + hx(empty) + '</p>'); return; }
    rows.forEach(r => T.push('  • ' + r));
    H.push('<table style="border-collapse:collapse;width:100%;font-size:13px">' + htmlRows.join('') + '</table>');
  };
  const tr = cells => '<tr>' + cells.map((c, i) => '<td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;' + (i === cells.length - 1 && /₽/.test(c) ? 'text-align:right;white-space:nowrap;font-weight:600' : '') + '">' + hx(c) + '</td>').join('') + '</tr>';
  sec('Погрузки сегодня (' + loads.length + ')', loads.map(t => (t.load_time || '') + ' №' + t.number + ' · ' + cl(t) + ' · ' + t.from_city + ' → ' + t.to_city + (t.status === 'Черновик' ? ' (черновик)' : '')),
    loads.map(t => tr([t.load_time || '', '№' + t.number, cl(t), t.from_city + ' → ' + t.to_city + (t.status === 'Черновик' ? ' (черновик)' : '')])), 'Погрузок на сегодня нет.');
  const tl = x => (x.due_date < today ? 'просрочено на ' + daysBetween(x.due_date, today) + ' дн.' : 'сегодня') + (x.trip_id && num[x.trip_id] ? ' · рейс №' + num[x.trip_id] : '');
  sec('Задачи: сегодня и просроченные (' + tasks.length + ')', tasks.map(x => x.title + ' — ' + tl(x)), tasks.map(x => tr([x.title, tl(x)])), 'Открытых задач на сегодня нет.');
  sec('Просроченная задолженность: ' + fmtMoney(sum(overdue)) + ' (' + overdue.length + ')', overdue.slice(0, 10).map(x => '№' + x.t.number + ' · ' + cl(x.t) + ' · ' + x.over + ' дн. · ' + fmtMoney(x.bal)),
    overdue.slice(0, 10).map(x => tr(['№' + x.t.number, cl(x.t), x.over + ' дн.', fmtMoney(x.bal)])), 'Просроченной задолженности нет.');
  sec('Ожидаемые оплаты на 7 дней: ' + fmtMoney(sum(soon)) + ' (' + soon.length + ')', soon.map(x => fmtDate(x.due) + ' · №' + x.t.number + ' · ' + cl(x.t) + ' · ' + fmtMoney(x.bal)),
    soon.map(x => tr([fmtDate(x.due), '№' + x.t.number, cl(x.t), fmtMoney(x.bal)])), 'В ближайшие 7 дней сроков оплаты нет.');
  const subject = 'RUTEMO · сводка на ' + fmtDate(today);
  return { subject: subject, text: subject + '\n' + T.join('\n'),
    html: '<div style="font-family:Arial,sans-serif;max-width:680px;color:#0f172a"><h2 style="margin:0 0 4px">' + hx(subject) + '</h2>' + H.join('') + '</div>' };
}

/* Предпросмотр сводки (дополнительный read-метод для проверки без почты). */
function summaryPreview(p) { return buildSummary(cidOf(p)); }

/* Отправка письма: на локальном этапе SMTP не настроен, отправка появится на выделенном сервере. */
function sendSummaryNow(p) {
  const to = str(p.email) || getSettings(cidOf(p)).summaryEmail;
  if (!to || !EMAIL_RE.test(to)) throw new AppError('Укажите корректный email для сводки.');
  throw new AppError('Отправка писем будет включена после переноса на сервер (нужен SMTP). Содержимое сводки можно проверить методом summaryPreview.');
}

/* ============================== РЕЗЕРВНАЯ КОПИЯ ============================== */
const BACKUP_PREFIX = 'RUTEMO_';
const BACKUP_KEEP = 30;

function backupDir() {
  const dir = path.join(process.cwd(), 'backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function backupCore() {
  const stamp = nowStr().replace(' ', '_').replace(/:/g, '');
  let name = BACKUP_PREFIX + stamp + '.db';
  for (let i = 1; fs.existsSync(path.join(backupDir(), name)); i++) name = BACKUP_PREFIX + stamp + '_' + i + '.db';
  const target = path.join(backupDir(), name);
  db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'");
  const list = fs.readdirSync(backupDir()).filter(f => f.indexOf(BACKUP_PREFIX) === 0 && f.endsWith('.db'))
    .map(f => ({ f: f, t: fs.statSync(path.join(backupDir(), f)).mtimeMs })).sort((a, b) => b.t - a.t);
  list.slice(BACKUP_KEEP).forEach(x => { try { fs.unlinkSync(path.join(backupDir(), x.f)); } catch (e) {} });
  const info = { at: nowStr(), ok: true, name: name, kept: Math.min(list.length, BACKUP_KEEP) };
  kvSet('LAST_BACKUP', JSON.stringify(info));
  return info;
}

function backupNow() {
  try {
    const info = backupCore();
    log('Настройки', '', '', 'резервная копия', [{ field: 'Файл', old: '', nw: info.name || '' }]);
    return info;
  } catch (e) {
    throw (e instanceof AppError) ? e : new AppError('Не удалось создать копию: ' + (e && e.message ? e.message : e));
  }
}

module.exports = { finance, dashboard, analytics, tripLog, journal, reminder, unpaidDigest, summaryPreview, sendSummaryNow, backupNow, buildSummary };
