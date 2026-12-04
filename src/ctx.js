'use strict';
/* ============================== Слой данных: контекст загрузки (аналог loadCtx_) ============================== */

const { db } = require('../db');
const { round2 } = require('./util');

/* Всё «живое» состояние одним срезом: рейсы без deleted_at, корзина, справочники,
   платежи только живых рейсов (как в оригинале), сумма оплаченного по каждому рейсу. */
function loadCtx() {
  const trips = db.prepare("SELECT * FROM trips WHERE deleted_at = ''").all();
  const trash = db.prepare("SELECT * FROM trips WHERE deleted_at <> ''").all();
  const clients = db.prepare('SELECT * FROM clients').all();
  const logists = db.prepare('SELECT * FROM logists').all();

  const live = {};
  trips.forEach(t => { live[t.id] = true; });

  const payments = db.prepare('SELECT * FROM payments').all().filter(p => live[p.trip_id]);

  const cm = {}, lm = {}, paid = {};
  clients.forEach(c => { cm[c.id] = c; });
  logists.forEach(l => { lm[l.id] = l; });
  payments.forEach(p => { paid[p.trip_id] = round2((paid[p.trip_id] || 0) + p.amount); });

  return { trips, trash, live, clients, logists, payments, cm, lm, paid };
}

module.exports = { loadCtx };
