'use strict';
/* ============ СПРАВОЧНИКИ, ФИЛЬТРЫ, ПЛАНЫ, НАСТРОЙКИ (перенос Code.gs) ============ */

const { db, kvGet, kvSet, tx } = require('../../db');
const { AppError } = require('../apperror');
const { round2, str, newId, EMAIL_RE } = require('../util');
const { nowStr, safeJson, resetHolidaysCache } = require('../dates');
const { log, diffObj } = require('../journal');
const { getSettings, getLastUi } = require('../settings');
const { cidOf, getOwned } = require('../tenant');

/* ---- клиенты (аналог saveClient_) ---- */
function saveClient(p) {
  const name = str(p.name), inn = str(p.inn);
  if (!name) throw new AppError('Укажите название клиента.');
  if (inn && !/^\d{10}(\d{2})?$/.test(inn)) throw new AppError('ИНН: 10 или 12 цифр.');
  const emails = (p.emails || []).map(str).filter(Boolean);
  if (emails.length < 1 || emails.length > 3) throw new AppError('Укажите от 1 до 3 email.');
  emails.forEach(e => { if (!EMAIL_RE.test(e)) throw new AppError('Некорректный email: ' + e); });
  if (str(p.deferral_days) === '') throw new AppError('Укажите отсрочку оплаты (количество дней).');
  const days = Number(p.deferral_days);
  if (!Number.isInteger(days) || days < 0 || days > 365) throw new AppError('Отсрочка — целое число дней от 0 до 365.');
  const state = ['active', 'inactive', 'archived'].indexOf(p.state) >= 0 ? p.state : 'active';
  const dtype = p.deferral_type === 'working' ? 'working' : 'calendar';
  const rec = { name: name, inn: inn, emails: emails.join(';'), deferral_days: days, deferral_type: dtype, state: state };
  const CL = { name: 'Название', inn: 'ИНН', emails: 'Email', deferral_days: 'Отсрочка (дней)', deferral_type: 'Тип дней отсрочки', state: 'Статус' };
  if (p.id) {
    const c = getOwned('clients', p.id, cidOf(p), 'Клиент не найден.');
    const next = Object.assign({}, c, rec);
    db.prepare('UPDATE clients SET name = ?, inn = ?, emails = ?, deferral_days = ?, deferral_type = ?, state = ? WHERE id = ?')
      .run(next.name, next.inn, next.emails, next.deferral_days, next.deferral_type, next.state, c.id);
    const ch = diffObj(Object.assign({}, c, { deferral_type: c.deferral_type || 'calendar' }), next, CL);
    if (ch.length) log('Клиент', c.id, '', 'изменение', ch);
    return { id: c.id };
  }
  const id = newId();
  db.prepare('INSERT INTO clients (id, name, inn, emails, deferral_days, deferral_type, state, created_at, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, rec.name, rec.inn, rec.emails, rec.deferral_days, rec.deferral_type, rec.state, nowStr(), cidOf(p));
  log('Клиент', id, '', 'создание', [{ field: 'Клиент', old: '', nw: rec.name }]);
  return { id: id };
}

/* ---- логисты (аналог saveLogist_) ---- */
function saveLogist(p) {
  const name = str(p.name), phone = str(p.phone), email = str(p.email);
  if (!name) throw new AppError('Укажите ФИО логиста.');
  if (email && !EMAIL_RE.test(email)) throw new AppError('Некорректный email.');
  const rec = { name: name, phone: phone, email: email, state: p.state === 'archived' ? 'archived' : 'active' };
  const LL = { name: 'ФИО', phone: 'Телефон', email: 'Email', state: 'Статус' };
  if (p.id) {
    const l = getOwned('logists', p.id, cidOf(p), 'Логист не найден.');
    const next = Object.assign({}, l, rec);
    db.prepare('UPDATE logists SET name = ?, phone = ?, email = ?, state = ? WHERE id = ?')
      .run(next.name, next.phone, next.email, next.state, l.id);
    const ch = diffObj(l, next, LL);
    if (ch.length) log('Логист', l.id, '', 'изменение', ch);
    return { id: l.id };
  }
  const id = newId();
  db.prepare('INSERT INTO logists (id, name, phone, email, state, company_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, rec.name, rec.phone, rec.email, rec.state, cidOf(p));
  log('Логист', id, '', 'создание', [{ field: 'Логист', old: '', nw: rec.name }]);
  return { id: id };
}

/* ---- наборы фильтров (аналог saveFilter_ / deleteFilter_) ---- */
function saveFilter(p) {
  const cid = cidOf(p);
  const name = str(p.name);
  if (!name) throw new AppError('Укажите название набора фильтров.');
  const params = JSON.stringify(p.params || {});
  const ex = db.prepare('SELECT * FROM filters WHERE company_id = ?').all(cid).filter(f => f.name.toLowerCase() === name.toLowerCase())[0];
  if (ex) { db.prepare('UPDATE filters SET params = ? WHERE id = ?').run(params, ex.id); return { id: ex.id }; }
  const id = newId();
  db.prepare('INSERT INTO filters (id, name, params, company_id) VALUES (?, ?, ?, ?)').run(id, name, params, cid);
  return { id: id };
}

function deleteFilter(p) {
  const ex = getOwned('filters', p.id, cidOf(p), 'Набор фильтров не найден.');
  db.prepare('DELETE FROM filters WHERE id = ?').run(ex.id);
  return { id: p.id };
}

/* ---- состояние интерфейса (аналог saveLastUi_; вместо PropertiesService — таблица ui_state) ---- */
function saveLastUi(p) {
  const cur = getLastUi() || {};
  cur.filters = p.filters || {};
  cur.sort = p.sort || null;
  if (p.mob) cur.fhideM = p.fhide === true; else cur.fhide = p.fhide === true;
  db.prepare('INSERT INTO ui_state (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
    .run(JSON.stringify(cur));
  return true;
}

/* ---- планы на месяц (аналог planRec_ / savePlan_ / savePlans_) ---- */
function planRec(p) {
  const period = str(p.period);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new AppError('Период указывается как ГГГГ-ММ.');
  const cnt = Number(p.plan_count === '' || p.plan_count === undefined ? 0 : p.plan_count);
  const sum = Number(String(p.plan_sum === undefined ? '' : p.plan_sum).replace(/\s/g, '').replace(',', '.') || 0);
  if (!Number.isInteger(cnt) || cnt < 0) throw new AppError('План по рейсам — целое число ≥ 0 (' + period + ').');
  if (!isFinite(sum) || sum < 0) throw new AppError('План по сумме — число ≥ 0 (' + period + ').');
  return { period: period, plan_count: cnt, plan_sum: round2(sum) };
}

/* Планы — отдельно у каждой компании (PK компании в таблице plans). */
function upsertPlan(rec, cid) {
  const ex = db.prepare('SELECT period FROM plans WHERE period = ? AND company_id = ?').get(rec.period, cid);
  if (ex) db.prepare('UPDATE plans SET plan_count = ?, plan_sum = ? WHERE period = ? AND company_id = ?').run(rec.plan_count, rec.plan_sum, rec.period, cid);
  else db.prepare('INSERT INTO plans (company_id, period, plan_count, plan_sum) VALUES (?, ?, ?, ?)').run(cid, rec.period, rec.plan_count, rec.plan_sum);
}

function savePlan(p) { const cid = cidOf(p); const rec = planRec(p); upsertPlan(rec, cid); return rec; }

function savePlans(p) {
  const cid = cidOf(p);
  const items = Array.isArray(p.items) ? p.items : [];
  if (items.length > 60) throw new AppError('Слишком много строк плана.');
  const recs = items.map(planRec);
  tx(() => recs.forEach(r => upsertPlan(r, cid)));
  return { count: recs.length };
}

/* ---- настройки и праздники (аналог saveSettings_; триггеры GAS не переносятся) ---- */
function saveSettings(p) {
  const cid = cidOf(p);
  const time = str(p.summaryTime) || '06:40', email = str(p.summaryEmail);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new AppError('Время указывается в формате ЧЧ:ММ.');
  if (email && !EMAIL_RE.test(email)) throw new AppError('Некорректный email для сводки.');
  if (p.summaryOn && !email) throw new AppError('Укажите email, на который отправлять утреннюю сводку.');
  const sig = str(p.signature);
  if (sig.length > 500) throw new AppError('Подпись — не длиннее 500 символов.');
  const dates = arr => {
    const out = [];
    (arr || []).forEach(d => {
      const x = str(d);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(x)) throw new AppError('Неверная дата в календаре: ' + x);
      if (out.indexOf(x) < 0) out.push(x);
    });
    if (out.length > 600) throw new AppError('Слишком много дат в календаре.');
    return out.sort();
  };
  const hol = { off: dates(p.holidays && p.holidays.off), on: dates(p.holidays && p.holidays.on) };
  const settings = { backupOn: !!p.backupOn, summaryOn: !!p.summaryOn, summaryEmail: email, summaryTime: time, summarySkipOff: p.summarySkipOff !== false, signature: sig };
  kvSet('SETTINGS:' + cid, JSON.stringify(settings));
  kvSet('HOLIDAYS:' + cid, JSON.stringify(hol));
  resetHolidaysCache();
  log('Настройки', '', '', 'изменение', []);
  const out = getSettings(cid);
  return out;
}

/* ---- состояние автоматизаций (аналог settingsInfo_; триггеры появятся на выделенном сервере) ---- */
function settingsInfo() {
  return { triggers: { backup: false, summary: false, ok: true },
    lastBackup: safeJson(kvGet('LAST_BACKUP') || 'null', null),
    lastSummary: safeJson(kvGet('LAST_SUMMARY') || 'null', null) };
}

module.exports = { saveClient, saveLogist, saveFilter, deleteFilter, saveLastUi, savePlan, savePlans, saveSettings, settingsInfo };
