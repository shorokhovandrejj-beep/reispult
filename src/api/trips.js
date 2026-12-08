'use strict';
/* ============================== Рейсы: запись (перенос Code.gs: РЕЙСЫ + КОРЗИНА) ============================== */

const { db, kvGet, kvSet } = require('../../db');
const { LABELS, EDITABLE, DATE_FIELDS, CATEGORIES, BASE_REQ } = require('../constants');
const { AppError } = require('../apperror');
const { round2, str, newId } = require('../util');
const { nowStr, todayStr } = require('../dates');
const { findTrip, findAnyTrip } = require('../dto');
const { allowedTargets, requiredKeys, requiredForStatus, missing, checkRev } = require('../rules');
const { log, nameOf, diffTrip, addHistory } = require('../journal');
const { resolveTripFleet, recordCombo } = require('./fleet');
const { upsertCities } = require('./cities');
const { cidOf } = require('../tenant');

const TRIP_COLS = ['id', 'number', 'client_id', 'category', 'logist_id', 'from_city', 'via_points', 'to_city',
  'load_date', 'unload_date', 'tariff', 'order_no', 'carrier', 'driver', 'truck', 'trailer',
  'driver_id', 'carrier_id', 'truck_id', 'trailer_id',
  'assignment_no', 'assignment_date', 'etrn_no', 'etrn_date', 'docs_received_date', 'docs_delivered_date',
  'invoice_no', 'note', 'status', 'created_at', 'updated_at', 'load_time', 'unload_time', 'deleted_at', 'rev', 'cargo_no'];

/* ---- валидация полей (аналог clean_) ---- */
function clean(fields) {
  const out = {};
  EDITABLE.forEach(k => {
    if (!fields || !(k in fields)) return;
    let v = fields[k];
    if (v === null || v === undefined) v = '';
    if (k === 'tariff') {
      if (v === '') { out[k] = ''; return; }
      const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
      if (!isFinite(n) || n < 0) throw new AppError('Тариф должен быть неотрицательным числом.');
      out[k] = round2(n);
      return;
    }
    v = String(v).trim();
    if (DATE_FIELDS.indexOf(k) >= 0 && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new AppError('Неверный формат даты: ' + LABELS[k]);
    if ((k === 'load_time' || k === 'unload_time') && v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new AppError('Время указывается как ЧЧ:ММ.');
    if (k === 'category' && v && CATEGORIES.indexOf(v) < 0) throw new AppError('Неизвестная категория: ' + v);
    out[k] = v;
  });
  return out;
}

/* ---- контроль ссылок и логики (аналог checkRefs_) ---- */
function checkRefs(next, prev, cid) {
  if (next.client_id && (!prev || prev.client_id !== next.client_id)) {
    const c = db.prepare('SELECT * FROM clients WHERE id = ? AND company_id = ?').get(next.client_id, cid);
    if (!c) throw new AppError('Клиент не найден в справочнике.');
    if (c.state === 'archived') throw new AppError('Клиент «' + c.name + '» в архиве и недоступен для выбора.');
  }
  if (next.logist_id && (!prev || prev.logist_id !== next.logist_id)) {
    const l = db.prepare('SELECT * FROM logists WHERE id = ? AND company_id = ?').get(next.logist_id, cid);
    if (!l) throw new AppError('Логист не найден в справочнике.');
    if (l.state === 'archived') throw new AppError('Логист «' + l.name + '» в архиве и недоступен для выбора.');
  }
  if (next.load_date && next.unload_date && next.unload_date < next.load_date)
    throw new AppError('Плановая выгрузка не может быть раньше даты погрузки.');
}

/* п. 3.2: у собственного транспорта логист и перевозчик очищаются и не восстанавливаются. */
const applyCategoryRule = next => { if (next.category === 'Собственный') { next.logist_id = ''; next.carrier_id = ''; } };

/* ---- Документооборот: автопереходы по датам документов ----
   Рейсы этих статусов контролируются в разделе «Документооборот»:
   внесение даты получения документов от водителя переводит в «Документы получены»,
   внесение даты отправки документов клиенту — в «Ожидание оплаты» (требует номер счёта). */
const DOCFLOW_ST = ['Завершён', 'Ожидание документов', 'Документы получены', 'Отправлен клиенту'];
function docsAutoAdvance(prev, next) {
  const recv = !prev.docs_received_date && !!next.docs_received_date;
  const deliv = !prev.docs_delivered_date && !!next.docs_delivered_date;
  if (deliv && DOCFLOW_ST.indexOf(prev.status) >= 0) return 'Ожидание оплаты';
  if (recv && ['Завершён', 'Ожидание документов'].indexOf(prev.status) >= 0) return 'Документы получены';
  return null;
}

/* Номера не переиспользуются после удаления (аналог nextNumber_ + TRIP_SEQ). */
/* Нумерация рейсов — отдельно у каждой компании (multi-tenant). */
function nextNumber(cid) {
  const max = Number(db.prepare('SELECT MAX(number) AS m FROM trips WHERE company_id = ?').get(cid).m) || 0;
  const key = 'TRIP_SEQ:' + cid;
  const seq = Math.max(Number(kvGet(key) || 0), max) + 1;
  kvSet(key, seq);
  return seq;
}

/* Единая запись рейса: увеличивает версию (rev) — на ней строится защита от одновременной правки. */
function writeTrip(t) {
  t.rev = (Number(t.rev) || 0) + 1;
  t.updated_at = nowStr();
  const updatable = TRIP_COLS.filter(c => c !== 'id');
  db.prepare('UPDATE trips SET ' + updatable.map(c => c + ' = ?').join(', ') + ' WHERE id = ?')
    .run(...updatable.map(c => t[c] === undefined ? '' : t[c]), t.id);
  return t;
}

/* ---- черновик ---- */
function createTrip(p) {
  const cid = cidOf(p);
  const f = clean(p.fields);
  const miss = missing(f, BASE_REQ);
  if (miss.length) throw new AppError('Заполните обязательные поля для черновика.', miss);
  if (!f.load_time) f.load_time = '12:00'; // время погрузки по умолчанию
  if (!f.unload_time) f.unload_time = '12:00'; // время выгрузки по умолчанию
  checkRefs(f, null, cid);
  Object.assign(f, resolveTripFleet(p.fields, null, cid)); // справочники: id + текстовый снапшот
  applyCategoryRule(f); // после resolveTripFleet: «Собственный» очищает логиста и перевозчика даже из формы
  const t = { id: newId(), number: nextNumber(cid), status: 'Черновик', created_at: nowStr(), updated_at: nowStr(), deleted_at: '', rev: 1, company_id: cid };
  TRIP_COLS.forEach(c => { if (t[c] === undefined) t[c] = f[c] !== undefined ? f[c] : ''; });
  t.tariff = t.tariff === '' ? 0 : Number(t.tariff);
  db.prepare('INSERT INTO trips (' + TRIP_COLS.join(',') + ', company_id) VALUES (' + TRIP_COLS.map(() => '?').join(',') + ', ?)')
    .run(...TRIP_COLS.map(c => t[c]), cid);
  addHistory(t.id, '', 'Черновик', 'создание');
  recordCombo(t); // для черновика no-op; комбинация запишется при смене статуса
  upsertCities(t, cid); // города рейса попадают в единый справочник городов компании
  log('Рейс', t.id, t.id, 'создание', [{ field: 'Рейс', old: '', nw: '№' + t.number + ' · ' + nameOf('client_id', t.client_id) + ' · ' + t.from_city + ' → ' + t.to_city }]);
  return { id: t.id, number: t.number };
}

/* ---- сохранение карточки ---- */
function updateTrip(p) {
  const cid = cidOf(p);
  const t = findTrip(p.id, cid);
  if (t.status === 'Оплачен') throw new AppError('Рейс оплачен: редактирование заблокировано.');
  checkRev(t, p);
  const f = clean(p.fields);
  const next = Object.assign({}, t, f);
  Object.assign(next, resolveTripFleet(p.fields, t, cid)); // справочники: id + снапшот + сброс ссылки при ручном тексте
  applyCategoryRule(next);
  if (!next.load_time) next.load_time = '12:00';
  if (!next.unload_time) next.unload_time = '12:00';
  const autoTo = docsAutoAdvance(t, next); // документы: даты определяют статус
  if (autoTo) next.status = autoTo;
  const miss = missing(next, requiredForStatus(next));
  if (miss.length) throw new AppError(autoTo === 'Ожидание оплаты' ? 'Для перевода в «Ожидание оплаты» заполните обязательные поля.' : 'Заполните обязательные поля.', miss);
  checkRefs(next, t, cid);
  const tariffChanged = f.tariff !== undefined && f.tariff !== t.tariff;
  const changes = diffTrip(t, next);
  writeTrip(next);
  recordCombo(next);
  upsertCities(next, cid); // города рейса попадают в единый справочник городов компании
  const logRows = autoTo ? [{ field: 'Статус', old: t.status, nw: autoTo }].concat(changes) : changes;
  if (logRows.length) log('Рейс', t.id, t.id, 'изменение', logRows);
  if (autoTo) addHistory(t.id, t.status, autoTo, 'авто');
  if (tariffChanged) autoPaid(t.id, cid);
  return { id: t.id };
}

/* ---- смена статуса ---- */
function changeStatus(p) {
  const cid = cidOf(p);
  const t = findTrip(p.id, cid), to = p.to;
  if (to === 'Оплачен') throw new AppError('Статус «Оплачен» устанавливается автоматически при полной оплате.');
  if (allowedTargets(t.status).indexOf(to) < 0) throw new AppError('Переход «' + t.status + '» → «' + to + '» не разрешён.');
  checkRev(t, p);
  const next = Object.assign({}, t, t.status === 'Оплачен' ? {} : clean(p.fields));
  if (t.status !== 'Оплачен') Object.assign(next, resolveTripFleet(p.fields, t, cid));
  applyCategoryRule(next);
  const miss = missing(next, requiredKeys(t.status, to, next.category));
  if (miss.length) throw new AppError('Для перехода «' + t.status + '» → «' + to + '» не хватает данных.', miss);
  checkRefs(next, t, cid);
  /* Допущение оригинала: если дата получения документов не указана — берём сегодняшнюю. */
  if (['Документы получены', 'Отправлен клиенту', 'Ожидание оплаты'].indexOf(to) >= 0 && !next.docs_received_date) next.docs_received_date = todayStr();
  next.status = to;
  const changes = diffTrip(t, next);
  writeTrip(next);
  recordCombo(next);
  addHistory(t.id, t.status, to, 'ручной');
  log('Рейс', t.id, t.id, 'статус', [{ field: 'Статус', old: t.status, nw: to }].concat(changes));
  return { id: t.id, status: to };
}

/* ---- «Оплачен» ставится автоматически при полной оплате ---- */
function autoPaid(tripId, cid) {
  const t = findTrip(tripId, cid);
  if (t.status === 'Оплачен' || t.status === 'Черновик') return false;
  const paid = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE trip_id = ? AND company_id = ?').get(tripId, cid).s;
  if (Number(t.tariff) > 0 && round2(paid) >= Number(t.tariff)) {
    const from = t.status;
    t.status = 'Оплачен';
    writeTrip(t);
    addHistory(tripId, from, 'Оплачен', 'авто');
    log('Рейс', tripId, tripId, 'статус (авто)', [{ field: 'Статус', old: from, nw: 'Оплачен' }]);
    return true;
  }
  return false;
}

/* ---- корзина ---- */
function deleteTrip(p) {
  if (p.confirm !== true) throw new AppError('Требуется подтверждение удаления.');
  const t = findTrip(p.id, cidOf(p));
  checkRev(t, p);
  t.deleted_at = nowStr();
  writeTrip(t);
  log('Рейс', t.id, t.id, 'в корзину', [{ field: 'Рейс', old: '', nw: '№' + t.number }]);
  return { id: t.id };
}

function restoreTrip(p) {
  const t = findAnyTrip(p.id, cidOf(p));
  if (!t || !t.deleted_at) throw new AppError('Рейс не найден в корзине.');
  t.deleted_at = '';
  writeTrip(t);
  log('Рейс', t.id, t.id, 'восстановление', [{ field: 'Рейс', old: '', nw: '№' + t.number }]);
  return { id: t.id };
}

function purgeMany(trips) {
  if (!trips.length) return;
  const ids = trips.map(t => t.id);
  const ph = ids.map(() => '?').join(',');
  db.prepare('DELETE FROM payments WHERE trip_id IN (' + ph + ')').run(...ids);
  db.prepare('DELETE FROM trip_history WHERE trip_id IN (' + ph + ')').run(...ids);
  db.prepare('DELETE FROM tasks WHERE trip_id IN (' + ph + ')').run(...ids);
  db.prepare('DELETE FROM trips WHERE id IN (' + ph + ')').run(...ids);
  trips.forEach(t => log('Рейс', t.id, '', 'удалён навсегда', [{ field: 'Рейс', old: '', nw: '№' + t.number }]));
}

function purgeTrip(p) {
  if (p.confirm !== true) throw new AppError('Требуется подтверждение.');
  const t = findAnyTrip(p.id, cidOf(p));
  if (!t || !t.deleted_at) throw new AppError('Навсегда можно удалить только рейс из корзины.');
  purgeMany([t]);
  return { id: p.id };
}

function emptyTrash(p) {
  if (p.confirm !== true) throw new AppError('Требуется подтверждение.');
  const list = db.prepare("SELECT * FROM trips WHERE deleted_at <> '' AND company_id = ?").all(cidOf(p));
  purgeMany(list);
  return { count: list.length };
}

/* ---- предпросмотр перехода (какие поля нужны) ---- */
function transitionCheck(p) {
  const t = findTrip(p.id, cidOf(p));
  if (!allowedTargets(t.status).includes(p.to)) throw new AppError('Переход «' + t.status + '» → «' + p.to + '» не разрешён.');
  const next = Object.assign({}, t, t.status === 'Оплачен' ? {} : clean(p.fields));
  applyCategoryRule(next);
  const keys = requiredKeys(t.status, p.to, next.category);
  const values = {};
  keys.forEach(k => { values[k] = next[k]; });
  return { required: keys.map(k => ({ key: k, label: LABELS[k] })), values };
}

module.exports = { createTrip, updateTrip, changeStatus, deleteTrip, restoreTrip, purgeTrip, emptyTrash, transitionCheck, autoPaid, clean, checkRefs, applyCategoryRule, nextNumber, writeTrip, purgeMany };
