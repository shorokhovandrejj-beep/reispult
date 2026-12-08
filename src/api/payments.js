'use strict';
/* ============================== ПЛАТЕЖИ (перенос Code.gs: ПЛАТЕЖИ) ============================== */

const { db } = require('../../db');
const { AppError } = require('../apperror');
const { round2, str, newId } = require('../util');
const { todayStr, nowStr } = require('../dates');
const { findTrip } = require('../dto');
const { autoPaid } = require('./trips');
const { log, fmtMoney, fmtDate } = require('../journal');
const { cidOf, getOwned } = require('../tenant');

/* Аналог parsePayment_: сумма > 0, дата yyyy-MM-dd (по умолчанию — сегодня). */
function parsePayment(p) {
  const amount = Number(String(p.amount === undefined ? '' : p.amount).replace(/\s/g, '').replace(',', '.'));
  if (!isFinite(amount) || amount <= 0) throw new AppError('Сумма платежа должна быть больше нуля.');
  const date = str(p.date) || todayStr();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppError('Неверный формат даты платежа.');
  return { amount: round2(amount), date: date };
}

/* Аналог paymentGuard_: в «Оплачен» — только просмотр, в «Черновике» — рано. */
function paymentGuard(t) {
  if (t.status === 'Оплачен') throw new AppError('Рейс оплачен: платежи доступны только для просмотра.');
  if (t.status === 'Черновик') throw new AppError('Платежи доступны после выхода рейса из черновика.');
}

function addPayment(p) {
  const cid = cidOf(p);
  const t = findTrip(p.trip_id, cid);
  paymentGuard(t);
  const v = parsePayment(p);
  const id = newId();
  db.prepare('INSERT INTO payments (id, trip_id, amount, date, created_at, request_id, company_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, t.id, v.amount, v.date, nowStr(), str(p.requestId), cid);
  log('Платёж', id, t.id, 'платёж добавлен', [{ field: 'Платёж', old: '', nw: fmtMoney(v.amount) + ' от ' + fmtDate(v.date) }]);
  return { autoPaid: autoPaid(t.id, cid), trip_id: t.id };
}

function updatePayment(p) {
  const cid = cidOf(p);
  const pay = getOwned('payments', p.id, cid, 'Платёж не найден.');
  paymentGuard(findTrip(pay.trip_id, cid));
  const v = parsePayment(p);
  db.prepare('UPDATE payments SET amount = ?, date = ? WHERE id = ?').run(v.amount, v.date, pay.id);
  log('Платёж', pay.id, pay.trip_id, 'платёж изменён', [{ field: 'Платёж', old: fmtMoney(pay.amount) + ' от ' + fmtDate(pay.date), nw: fmtMoney(v.amount) + ' от ' + fmtDate(v.date) }]);
  return { autoPaid: autoPaid(pay.trip_id, cid), trip_id: pay.trip_id };
}

function deletePayment(p) {
  const cid = cidOf(p);
  const pay = getOwned('payments', p.id, cid, 'Платёж не найден.');
  paymentGuard(findTrip(pay.trip_id, cid));
  db.prepare('DELETE FROM payments WHERE id = ?').run(pay.id);
  log('Платёж', pay.id, pay.trip_id, 'платёж удалён', [{ field: 'Платёж', old: fmtMoney(pay.amount) + ' от ' + fmtDate(pay.date), nw: '' }]);
  return { id: p.id, trip_id: pay.trip_id };
}

module.exports = { addPayment, updatePayment, deletePayment, parsePayment, paymentGuard };
