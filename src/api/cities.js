/*
 * Единый справочник городов погрузки и выгрузки.
 * Наполняется автоматически: при сохранении рейса его города (отправления и назначения)
 * добавляются в справочник, если их там ещё нет. Дубликаты исключаются на уровне БД (UNIQUE).
 */
const { db } = require('../../db');
const { str, newId } = require('../util');

/** Нормализация названия города: лишние пробелы убираются, первая буква каждого слова — заглавная. */
function normCity(s) {
  return str(s).replace(/\s+/g, ' ').split(' ').filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}

/** Весь справочник (отсортированный список названий). */
function citiesList() {
  return db.prepare('SELECT name FROM cities ORDER BY name').all().map(r => r.name);
}

/** Добавить города рейса в справочник. Сравнение без учёта регистра — в JS,
 *  т.к. LOWER() в SQLite не обрабатывает кириллицу. */
function upsertCities(t) {
  const have = {};
  citiesList().forEach(n => { have[n.toLowerCase()] = true; });
  const ins = db.prepare('INSERT INTO cities (id, name) VALUES (?, ?)');
  [t.from_city, t.to_city].forEach(v => {
    const name = normCity(v);
    const key = name.toLowerCase();
    if (name && !have[key]) { ins.run(newId(), name); have[key] = true; }
  });
}

module.exports = { normCity, citiesList, upsertCities };
