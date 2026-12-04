'use strict';
/* ============================== Журнал изменений и история статусов (аналог log_, diff*) ============================== */

const { db } = require('../db');
const { LABELS, EDITABLE } = require('./constants');
const { newId } = require('./util');
const { nowStr } = require('./dates');

/* Автор действий: на этапе без авторизации берётся из .env (APP_ACTOR). */
let ACTOR_ = null;
const actor = () => {
  if (ACTOR_ === null) ACTOR_ = (process.env.APP_ACTOR || '').trim() || 'владелец';
  return ACTOR_;
};

const cut = v => { const t = (v === undefined || v === null) ? '' : String(v); return t.length > 300 ? t.slice(0, 297) + '…' : t; };

const fmtMoney = n => {
  const s = Math.abs(Math.round((Number(n) || 0) * 100) / 100).toFixed(2).split('.');
  return (n < 0 ? '-' : '') + s[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ',' + s[1] + ' ₽';
};

const fmtDate = d => d ? d.slice(8, 10) + '.' + d.slice(5, 7) + '.' + d.slice(0, 4) : '';

/* changes: [{field, old, nw}] — по строке на каждое изменённое поле. */
function log(entity, entityId, tripId, action, changes) {
  const at = nowStr(), who = actor();
  const list = (changes && changes.length) ? changes : [{ field: '', old: '', nw: '' }];
  const ins = db.prepare('INSERT INTO journal (id, at, actor, entity, entity_id, trip_id, action, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  list.forEach(c => ins.run(newId(), at, who, entity, entityId, tripId || '', action, cut(c.field), cut(c.old), cut(c.nw)));
}

function nameOf(key, v) {
  if (!v) return '';
  if (key === 'client_id') { const c = db.prepare('SELECT name FROM clients WHERE id = ?').get(v); return c ? c.name : v; }
  if (key === 'logist_id') { const l = db.prepare('SELECT name FROM logists WHERE id = ?').get(v); return l ? l.name : v; }
  return v;
}

function diffTrip(prev, next) {
  const out = [];
  EDITABLE.forEach(k => {
    const a = String(prev[k] === undefined || prev[k] === null ? '' : prev[k]), b = String(next[k] === undefined || next[k] === null ? '' : next[k]);
    if (a !== b) out.push({ field: LABELS[k], old: nameOf(k, a), nw: nameOf(k, b) });
  });
  return out;
}

function diffObj(prev, next, labels) {
  const out = [];
  Object.keys(labels).forEach(k => {
    const a = String(prev[k] === undefined || prev[k] === null ? '' : prev[k]), b = String(next[k] === undefined || next[k] === null ? '' : next[k]);
    if (a !== b) out.push({ field: labels[k], old: a, nw: b });
  });
  return out;
}

function addHistory(tripId, from, to, source) {
  db.prepare('INSERT INTO trip_history (id, trip_id, from_status, to_status, source, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(newId(), tripId, from, to, source || 'ручной', nowStr());
}

module.exports = { actor, log, nameOf, diffTrip, diffObj, addHistory, fmtMoney, fmtDate, cut };
