'use strict';
/* ============================== Справочники водителей/перевозчиков/тягачей/прицепов (ЭТАП 3) ==============================
   Новый модуль ЭТАПА 3 (вне исходного Code.gs). Правила по ТЗ:
   - нормализация ввода и на сервере (normFio / normPlate);
   - защита от дублей: перевозчики (название, ИНН), тягачи и прицепы (госномер);
   - у водителей одинаковые ФИО разрешены — блокируется только ПОЛНОСТЬЮ идентичная запись;
   - архивные записи недоступны для выбора в новых рейсах, но остаются в истории старых. */

const { db } = require('../../db');
const { AppError } = require('../apperror');
const { str, newId, normFio, normPlate, PLATE_AUTO_RE, PLATE_TRAILER_RE } = require('../util');
const { nowStr } = require('../dates');
const { log, diffObj } = require('../journal');
const { cidOf, getOwned } = require('../tenant');

const STATES = ['active', 'inactive', 'archived'];
const stateOf = v => (STATES.indexOf(v) >= 0 ? v : 'active');

const fioOf = d => [d.last, d.first, d.middle].filter(Boolean).join(' ');

/* Телефон храним в едином виде: только цифры и «+» — чтобы дубликаты находились независимо от формата ввода. */
const normPhone = s => str(s).replace(/[^\d+]/g, '');

/* Сравнение названий без учёта регистра: COLLATE NOCASE в SQLite не работает с кириллицей. */
const nameTaken = (table, name, excludeId, cid) =>
  db.prepare('SELECT id, name FROM ' + table + ' WHERE company_id = ?').all(cid)
    .some(r => r.name.toLowerCase() === name.toLowerCase() && r.id !== excludeId);

/* ============================== Водители ============================== */
function saveDriver(p) {
  const cid = cidOf(p);
  /* ФИО можно передать одним полем (p.fio) или раздельно (p.last/p.first/p.middle). */
  let parts;
  if (str(p.fio)) {
    parts = normFio(p.fio).split(' ').filter(Boolean);
  } else {
    if (!str(p.last)) throw new AppError('Укажите фамилию водителя.');
    parts = normFio([p.last, p.first, p.middle].filter(str).join(' ')).split(' ').filter(Boolean);
  }
  const last = parts[0] || '', first = parts[1] || '', middle = parts.slice(2).join(' ') || '';
  if (!last) throw new AppError('Укажите фамилию водителя.');
  const phone = normPhone(p.phone), note = str(p.note), state = stateOf(p.state);
  if (phone && !/^[\d\s()+\-]{5,20}$/.test(phone)) throw new AppError('Некорректный телефон водителя.');

  const rec = { last, first, middle, phone, note, state };
  const DL = { last: 'Фамилия', first: 'Имя', middle: 'Отчество', phone: 'Телефон', note: 'Примечание', state: 'Статус' };

  if (p.id) {
    const d = getOwned('drivers', p.id, cid, 'Водитель не найден.');
    const next = Object.assign({}, d, rec);
    db.prepare('UPDATE drivers SET last = ?, first = ?, middle = ?, phone = ?, note = ?, state = ? WHERE id = ?')
      .run(next.last, next.first, next.middle, next.phone, next.note, next.state, d.id);
    const ch = diffObj(d, next, DL);
    if (ch.length) log('Водитель', d.id, '', 'изменение', ch);
    return { id: d.id };
  }

  /* Точная копия (ФИО + телефон) уже есть — дубликат. Разные люди с одинаковыми ФИО проходят. */
  const dup = db.prepare('SELECT id FROM drivers WHERE last = ? AND first = ? AND middle = ? AND phone = ? AND company_id = ?')
    .get(last, first, middle, phone, cid);
  if (dup) throw new AppError('Водитель с такими данными уже есть в справочнике.');

  const id = newId();
  db.prepare('INSERT INTO drivers (id, last, first, middle, phone, note, state, created_at, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, last, first, middle, phone, note, state, nowStr(), cid);
  log('Водитель', id, '', 'создание', [{ field: 'Водитель', old: '', nw: fioOf({ last, first, middle }) }]);
  return { id };
}

/* ============================== Перевозчики ============================== */
function saveCarrier(p) {
  const cid = cidOf(p);
  const name = str(p.name).replace(/\s+/g, ' ');
  if (!name) throw new AppError('Укажите название перевозчика.');
  const inn = str(p.inn);
  if (inn && !/^\d{10}(\d{2})?$/.test(inn)) throw new AppError('ИНН: 10 или 12 цифр.');
  const contacts = str(p.contacts), note = str(p.note), state = stateOf(p.state);
  const rec = { name, inn, contacts, note, state };
  const CL = { name: 'Название', inn: 'ИНН', contacts: 'Контакты', note: 'Примечание', state: 'Статус' };

  if (p.id) {
    const c = getOwned('carriers', p.id, cid, 'Перевозчик не найден.');
    if (nameTaken('carriers', name, c.id, cid)) throw new AppError('Перевозчик с таким названием уже есть в справочнике.');
    if (inn) {
      const clashInn = db.prepare('SELECT id FROM carriers WHERE inn = ? AND id != ? AND company_id = ?').get(inn, c.id, cid);
      if (clashInn) throw new AppError('Перевозчик с таким ИНН уже есть в справочнике.');
    }
    const next = Object.assign({}, c, rec);
    db.prepare('UPDATE carriers SET name = ?, inn = ?, contacts = ?, note = ?, state = ? WHERE id = ?')
      .run(next.name, next.inn, next.contacts, next.note, next.state, c.id);
    const ch = diffObj(c, next, CL);
    if (ch.length) log('Перевозчик', c.id, '', 'изменение', ch);
    return { id: c.id };
  }

  if (nameTaken('carriers', name, null, cid))
    throw new AppError('Перевозчик с таким названием уже есть в справочнике.');
  if (inn && db.prepare('SELECT id FROM carriers WHERE inn = ? AND company_id = ?').get(inn, cid))
    throw new AppError('Перевозчик с таким ИНН уже есть в справочнике.');

  const id = newId();
  db.prepare('INSERT INTO carriers (id, name, inn, contacts, note, state, created_at, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, name, inn, contacts, note, state, nowStr(), cid);
  log('Перевозчик', id, '', 'создание', [{ field: 'Перевозчик', old: '', nw: name }]);
  return { id };
}

/* ============================== Тягачи и прицепы ============================== */
function plateValid(p, kind) {
  const plate = normPlate(p.plate);
  if (!plate) throw new AppError(kind === 'trailer' ? 'Укажите госномер прицепа.' : 'Укажите госномер тягача.');
  const okRe = kind === 'trailer' ? PLATE_TRAILER_RE : PLATE_AUTO_RE;
  if (!okRe.test(plate)) {
    throw new AppError(kind === 'trailer'
      ? 'Госномер не похож на формат РФ (пример: ВЕ456777). Проверьте номер.'
      : 'Госномер не похож на формат РФ (пример: А123ВС152). Проверьте номер.');
  }
  return plate;
}

function saveVehicle(p) { return savePlated(p, 'vehicle'); }
function saveTrailer(p) { return savePlated(p, 'trailer'); }

function savePlated(p, kind) {
  const cid = cidOf(p);
  const isTr = kind === 'trailer';
  const table = isTr ? 'trailers' : 'vehicles';
  const label = isTr ? 'Прицеп' : 'Тягач';
  const plate = plateValid(p, kind);
  const extra = str(isTr ? p.type : p.brand); // тип прицепа / марка тягача
  const note = str(p.note), state = stateOf(p.state);
  const rec = isTr ? { plate, type: extra, note, state } : { plate, brand: extra, note, state };
  const LL = isTr ? { plate: 'Госномер', type: 'Тип', note: 'Примечание', state: 'Статус' }
                  : { plate: 'Госномер', brand: 'Марка', note: 'Примечание', state: 'Статус' };

  if (p.id) {
    const v = getOwned(table, p.id, cid, label + ' не найден.');
    const clash = db.prepare('SELECT id FROM ' + table + ' WHERE plate = ? AND id != ? AND company_id = ?').get(plate, v.id, cid);
    if (clash) throw new AppError(label + ' с таким госномером уже есть в справочнике.');
    const next = Object.assign({}, v, rec);
    db.prepare('UPDATE ' + table + ' SET plate = ?, ' + (isTr ? 'type' : 'brand') + ' = ?, note = ?, state = ? WHERE id = ?')
      .run(next.plate, next[isTr ? 'type' : 'brand'], next.note, next.state, v.id);
    const ch = diffObj(v, next, LL);
    if (ch.length) log(label, v.id, '', 'изменение', ch);
    return { id: v.id };
  }

  if (db.prepare('SELECT id FROM ' + table + ' WHERE plate = ? AND company_id = ?').get(plate, cid))
    throw new AppError(label + ' с таким госномером уже есть в справочнике.');

  const id = newId();
  if (isTr) db.prepare('INSERT INTO trailers (id, plate, type, note, state, created_at, company_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, plate, extra, note, state, nowStr(), cid);
  else db.prepare('INSERT INTO vehicles (id, plate, brand, note, state, created_at, company_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, plate, extra, note, state, nowStr(), cid);
  log(label, id, '', 'создание', [{ field: label, old: '', nw: plate }]);
  return { id };
}

/* ============================== История комбинаций водителя ==============================
   Читающий метод для блока «Ранее использовавшийся транспорт» (ЭТАП 4).
   Сортировка: последняя использованная, затем самая частая. */
function driverCombos(p) {
  const cid = cidOf(p);
  if (!str(p.driver_id)) throw new AppError('Не указан водитель.');
  getOwned('drivers', p.driver_id, cid, 'Водитель не найден.');
  const combos = db.prepare(`
    SELECT tc.carrier_id, tc.truck_id, tc.trailer_id, tc.last_used, tc.uses,
           cr.name AS carrier_name,
           v.plate AS truck_plate, v.brand AS truck_brand,
           tr.plate AS trailer_plate, tr.type AS trailer_type
    FROM trip_combos tc
    LEFT JOIN carriers cr ON cr.id = tc.carrier_id
    LEFT JOIN vehicles v  ON v.id  = tc.truck_id
    LEFT JOIN trailers tr ON tr.id = tc.trailer_id
    WHERE tc.driver_id = ? AND tc.company_id = ?
    ORDER BY tc.last_used DESC, tc.uses DESC
    LIMIT 20`).all(p.driver_id, cid);
  return { combos };
}

/* ============================== Связка со рейсами ==============================
   Разбирает поля driver_id/carrier_id/truck_id/trailer_id из формы рейса:
   - id найден в справочнике -> проставляем id + текстовый снапшот (driver/carrier/truck/trailer);
   - id не менялся с прошлой версии рейса -> проверку архива пропускаем (старые рейсы открываются);
   - изменён только текст (ручной ввод без выбора из справочника) -> ссылка очищается. */
const FLEET_PARTS = [
  { id: 'driver_id',  text: 'driver',  table: 'drivers',  label: 'Водитель' },
  { id: 'carrier_id', text: 'carrier', table: 'carriers', label: 'Перевозчик' },
  { id: 'truck_id',   text: 'truck',   table: 'vehicles', label: 'Тягач' },
  { id: 'trailer_id', text: 'trailer', table: 'trailers', label: 'Прицеп' }
];

function snapshotText(part, rec) {
  if (part.table === 'drivers') return fioOf(rec);
  if (part.table === 'carriers') return rec.name;
  return rec.plate; // vehicles и trailers: текст рейса = госномер (как было принято в UI)
}

function resolveTripFleet(fields, prev, cid) {
  const out = {};
  FLEET_PARTS.forEach(part => {
    const idGiven = fields && (part.id in fields);
    const textGiven = fields && (part.text in fields);
    if (idGiven) {
      const v = str(fields[part.id]);
      if (v) {
        if (prev && prev[part.id] === v) { /* без изменений: архив не мешает открыть старый рейс */ }
        else {
          const rec = db.prepare('SELECT * FROM ' + part.table + ' WHERE id = ? AND company_id = ?').get(v, cid);
          if (!rec) throw new AppError(part.label + ' не найден в справочнике.');
          if (rec.state === 'archived') throw new AppError(part.label + ' «' + snapshotText(part, rec) + '» в архиве и недоступен для выбора.');
        }
        const rec2 = db.prepare('SELECT * FROM ' + part.table + ' WHERE id = ? AND company_id = ?').get(v, cid);
        out[part.id] = v;
        out[part.text] = rec2 ? snapshotText(part, rec2) : '';
      } else {
        out[part.id] = '';
        if (textGiven) out[part.text] = str(fields[part.text]);
      }
    } else if (textGiven) {
      /* текст изменён вручную, из справочника ничего не выбрано -> ссылка сбрасывается */
      out[part.id] = '';
    }
  });
  return out;
}

/* Запоминание комбинации при сохранении рейса (не черновика). */
function recordCombo(t) {
  if (!t || !t.driver_id || t.status === 'Черновик') return;
  db.prepare(`INSERT INTO trip_combos (driver_id, carrier_id, truck_id, trailer_id, last_used, uses, company_id)
    VALUES (?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(driver_id, carrier_id, truck_id, trailer_id)
    DO UPDATE SET last_used = excluded.last_used, uses = uses + 1`)
    .run(t.driver_id, t.carrier_id || '', t.truck_id || '', t.trailer_id || '', t.updated_at || nowStr(), t.company_id || '');
}

module.exports = { saveDriver, saveCarrier, saveVehicle, saveTrailer, driverCombos, resolveTripFleet, recordCombo };
