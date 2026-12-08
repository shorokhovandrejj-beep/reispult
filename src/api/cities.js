/*
 * Единый справочник городов погрузки и выгрузки — У КАЖДОЙ КОМПАНИИ СВОЙ (SaaS этап 2).
 * Наполняется автоматически: при сохранении рейса его города (отправления и назначения)
 * добавляются в справочник компании, если их там ещё нет. Дубликаты исключаются на уровне БД (UNIQUE).
 */
const { db } = require('../../db');
const { str, newId } = require('../util');

/** Нормализация названия города: лишние пробелы убираются, первая буква каждого слова — заглавная. */
function normCity(s) {
  return str(s).replace(/\s+/g, ' ').split(' ').filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}

/** Справочник компании (отсортированный список названий). Принимает и cid (внутренние вызовы),
 *  и payload запроса (API): компания берётся ТОЛЬКО из сессии (_companyId), никогда из тела запроса. */
function citiesList(arg) {
  const cid = (arg && typeof arg === 'object') ? (arg._companyId || '') : (arg || '');
  return db.prepare('SELECT name FROM cities WHERE company_id = ? ORDER BY name').all(cid).map(r => r.name);
}

/** Добавить города рейса в справочник компании. Сравнение без учёта регистра — в JS,
 *  т.к. LOWER() в SQLite не обрабатывает кириллицу. */
function upsertCities(t, cid) {
  const have = {};
  citiesList(cid).forEach(n => { have[n.toLowerCase()] = true; });
  const ins = db.prepare('INSERT INTO cities (id, name, company_id) VALUES (?, ?, ?)');
  [t.from_city, t.to_city].forEach(v => {
    const name = normCity(v);
    const key = name.toLowerCase();
    if (name && !have[key]) { ins.run(newId(), name, cid || ''); have[key] = true; }
  });
}

module.exports = { normCity, citiesList, upsertCities };
