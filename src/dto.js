'use strict';
/* ============================== DTO и списки для клиента (перенос из Code.gs) ==============================
   SaaS этап 2: все выборки строго внутри компании (cid из сессии). */

const { db, kvGet } = require('../db');
const { round2 } = require('./util');
const { makeWorkdayFns, addDays } = require('./dates');
const { AppError } = require('./apperror');

/* Рабочие дни/праздники — ПОКОМПАННО (ключ kv 'HOLIDAYS:<cid>', fallback на legacy 'HOLIDAYS'). */
const WF_ = {};
function workfnsFor(cid) {
  if (!WF_[cid || '']) {
    const key = (cid && kvGet('HOLIDAYS:' + cid) !== null) ? 'HOLIDAYS:' + cid : 'HOLIDAYS';
    WF_[cid || ''] = makeWorkdayFns(kvGet, key);
  }
  return WF_[cid || ''];
}

const docsState = t => {
  if (t.docs_delivered_date) return 'Доставлены клиенту';
  if (t.docs_received_date) return 'Получены от перевозчика';
  return 'Не получены';
};

/* Срок оплаты = дата получения документов от перевозчика + отсрочка клиента
   (календарные или рабочие дни — по настройке клиента). */
function dueDate(t, c, cid) {
  if (!(t.docs_received_date && c)) return '';
  const n = Number(c.deferral_days) || 0;
  return c.deferral_type === 'working' ? workfnsFor(cid).addWorkDays(t.docs_received_date, n) : addDays(t.docs_received_date, n);
}

function tripDto(t, ctx) {
  const c = ctx.cm[t.client_id], l = ctx.lm[t.logist_id], paid = ctx.paid[t.id] || 0;
  const o = {};
  Object.keys(t).forEach(k => { o[k] = t[k]; });
  o.client_name = c ? c.name : '—';
  o.client_inn = c ? c.inn : '';
  o.client_state = c ? c.state : '';
  o.logist_name = l ? l.name : '';
  o.paid = paid;
  o.balance = round2((Number(t.tariff) || 0) - paid);
  o.docs_state = docsState(t);
  o.due_date = dueDate(t, c, ctx.cid);
  o.locked = t.status === 'Оплачен';
  o.rev = Number(t.rev) || 0;
  return o;
}

const clientDto = c => ({
  id: c.id, name: c.name, inn: c.inn, emails: c.emails ? c.emails.split(';').filter(Boolean) : [],
  deferral_days: c.deferral_days, deferral_type: c.deferral_type === 'working' ? 'working' : 'calendar', state: c.state
});

const logistDto = l => ({ id: l.id, name: l.name, phone: l.phone, email: l.email, state: l.state });
const payDto = x => ({ id: x.id, trip_id: x.trip_id, amount: x.amount, date: x.date });
const histDto = h => ({ trip_id: h.trip_id, from: h.from_status, to: h.to_status, source: h.source, at: h.at });

function taskDto(x, tnum) {
  const t = x.trip_id ? tnum[x.trip_id] : null;
  return { id: x.id, trip_id: x.trip_id, trip_number: t ? t.number : null, title: x.title, note: x.note,
    due_date: x.due_date, status: x.status === 'done' ? 'done' : 'open', created_at: x.created_at, done_at: x.done_at };
}

function tasksList(ctx) {
  const tnum = {};
  ctx.trips.forEach(t => { tnum[t.id] = t; });
  return db.prepare('SELECT * FROM tasks WHERE company_id = ?').all(ctx.cid)
    .filter(x => !x.trip_id || ctx.live[x.trip_id])
    .map(x => taskDto(x, tnum));
}

function trashList(ctx) {
  return ctx.trash.map(t => ({
    id: t.id, number: t.number, client_name: ctx.cm[t.client_id] ? ctx.cm[t.client_id].name : '—',
    from_city: t.from_city, to_city: t.to_city, tariff: t.tariff, deleted_at: t.deleted_at
  }));
}

const safeJson_ = s => { try { return JSON.parse(s); } catch (e) { return {}; } };

const filtersList = cid => db.prepare('SELECT * FROM filters WHERE company_id = ?').all(cid || '')
  .map(f => ({ id: f.id, name: f.name, params: safeJson_(f.params) }));

/* Рейс ищется ТОЛЬКО внутри компании (cid обязателен): чужой id неотличим от несуществующего. */
function findTrip(id, cid) {
  if (!cid) throw new AppError('Требуется вход.', null, 'auth');
  const t = db.prepare("SELECT * FROM trips WHERE id = ? AND deleted_at = '' AND company_id = ?").get(id, cid);
  if (!t) throw new AppError('Рейс не найден (возможно, удалён или в корзине).');
  return t;
}

function findAnyTrip(id, cid) {
  if (!cid) throw new AppError('Требуется вход.', null, 'auth');
  return db.prepare('SELECT * FROM trips WHERE id = ? AND company_id = ?').get(id, cid) || null;
}

/* ---- справочники водителей и транспорта (ЭТАП 3) ---- */
const driverDto = d => ({
  id: d.id, last: d.last, first: d.first, middle: d.middle,
  name: [d.last, d.first, d.middle].filter(Boolean).join(' '),
  phone: d.phone, note: d.note, state: d.state
});
const carrierDto = c => ({ id: c.id, name: c.name, inn: c.inn, contacts: c.contacts, note: c.note, state: c.state });
const vehicleDto = v => ({ id: v.id, plate: v.plate, brand: v.brand, note: v.note, state: v.state });
const trailerDto = r => ({ id: r.id, plate: r.plate, type: r.type, note: r.note, state: r.state });

const driversList  = cid => db.prepare('SELECT * FROM drivers  WHERE company_id = ? ORDER BY last, first').all(cid || '').map(driverDto);
const carriersList = cid => db.prepare('SELECT * FROM carriers WHERE company_id = ? ORDER BY name').all(cid || '').map(carrierDto);
const vehiclesList = cid => db.prepare('SELECT * FROM vehicles WHERE company_id = ? ORDER BY plate').all(cid || '').map(vehicleDto);
const trailersList = cid => db.prepare('SELECT * FROM trailers WHERE company_id = ? ORDER BY plate').all(cid || '').map(trailerDto);

module.exports = {
  docsState, dueDate, workfnsFor, tripDto, clientDto, logistDto, payDto, histDto, taskDto,
  tasksList, trashList, filtersList, findTrip, findAnyTrip,
  driverDto, carrierDto, vehicleDto, trailerDto,
  driversList, carriersList, vehiclesList, trailersList
};
