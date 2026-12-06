'use strict';
/* ============================== SQLite: подключение и схема ==============================
   Используется встроенный в Node.js модуль node:sqlite (Node 22.5+),
   чтобы проект собирался на Windows без компиляторов и Visual Studio. */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { str, newId, normFio, normPlate } = require('../src/util');

const dbPath = process.env.DB_PATH || './data/reispult.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

/* Схема 1:1 со SCHEMA из Code.gs (листы Таблицы -> таблицы SQLite).
   Текстовые даты 'yyyy-MM-dd' и метки времени 'yyyy-MM-dd HH:mm:ss' сохраняем
   как TEXT — вся логика оригинала построена на строках. */
db.exec(`
CREATE TABLE IF NOT EXISTS trips (
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL,
  client_id TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  logist_id TEXT NOT NULL DEFAULT '',
  from_city TEXT NOT NULL DEFAULT '',
  via_points TEXT NOT NULL DEFAULT '',
  to_city TEXT NOT NULL DEFAULT '',
  load_date TEXT NOT NULL DEFAULT '',
  unload_date TEXT NOT NULL DEFAULT '',
  tariff REAL NOT NULL DEFAULT 0,
  order_no TEXT NOT NULL DEFAULT '',
  carrier TEXT NOT NULL DEFAULT '',
  driver TEXT NOT NULL DEFAULT '',
  truck TEXT NOT NULL DEFAULT '',
  trailer TEXT NOT NULL DEFAULT '',
  assignment_no TEXT NOT NULL DEFAULT '',
  assignment_date TEXT NOT NULL DEFAULT '',
  etrn_no TEXT NOT NULL DEFAULT '',
  etrn_date TEXT NOT NULL DEFAULT '',
  docs_received_date TEXT NOT NULL DEFAULT '',
  docs_delivered_date TEXT NOT NULL DEFAULT '',
  invoice_no TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Черновик',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  load_time TEXT NOT NULL DEFAULT '',
  unload_time TEXT NOT NULL DEFAULT '',
  deleted_at TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 0,
  cargo_no TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_trips_status  ON trips(status);
CREATE INDEX IF NOT EXISTS idx_trips_deleted ON trips(deleted_at);
CREATE INDEX IF NOT EXISTS idx_trips_load    ON trips(load_date);

CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  inn TEXT NOT NULL DEFAULT '',
  emails TEXT NOT NULL DEFAULT '',
  deferral_days INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT '',
  deferral_type TEXT NOT NULL DEFAULT 'calendar'
);

CREATE TABLE IF NOT EXISTS logists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id),
  amount REAL NOT NULL DEFAULT 0,
  date TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  request_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_payments_trip ON payments(trip_id);

CREATE TABLE IF NOT EXISTS trip_history (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'ручной',
  at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_history_trip ON trip_history(trip_id);

CREATE TABLE IF NOT EXISTS plans (
  period TEXT PRIMARY KEY,
  plan_count INTEGER NOT NULL DEFAULT 0,
  plan_sum REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS filters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT '',
  done_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_tasks_trip ON tasks(trip_id);

CREATE TABLE IF NOT EXISTS journal (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  entity TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  trip_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  field TEXT NOT NULL DEFAULT '',
  old_value TEXT NOT NULL DEFAULT '',
  new_value TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_journal_trip ON journal(trip_id);

/* Замена PropertiesService: настройки, праздники, TRIP_SEQ, LAST_BACKUP, LAST_SUMMARY. */
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

/* Замена PropertiesService.getUserProperties (LAST_UI). */
CREATE TABLE IF NOT EXISTS ui_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL DEFAULT '{}'
);
`);

/* ============================== Справочники водителей и транспорта (ЭТАП 2) ==============================
   Принципы (по ТЗ):
   - ФИО водителей НЕ уникальны (два разных человека могут совпадать); блокируется только
     ПОЛНОСТЬЮ идентичная запись (ФИО + телефон).
   - Тексты в trips (carrier/driver/truck/trailer) остаются как снапшот — ничего не удаляем.
   - Связь рейса со справочниками — через *_id колонки trips (добавляются ниже).
   - История комбинаций — trip_combos ('' вместо отсутствующей части, т.к. NULL
      в SQLite UNIQUE не считается одинаковым). */
db.exec(`
CREATE TABLE IF NOT EXISTS drivers (
  id TEXT PRIMARY KEY,
  last TEXT NOT NULL,
  first TEXT NOT NULL DEFAULT '',
  middle TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_drivers_fio_phone ON drivers(last, first, middle, phone);
CREATE INDEX IF NOT EXISTS idx_drivers_state ON drivers(state);

CREATE TABLE IF NOT EXISTS carriers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  inn TEXT NOT NULL DEFAULT '',
  contacts TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_carriers_name ON carriers(name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_carriers_inn ON carriers(inn) WHERE inn != '';
CREATE INDEX IF NOT EXISTS idx_carriers_state ON carriers(state);

CREATE TABLE IF NOT EXISTS vehicles (
  id TEXT PRIMARY KEY,
  plate TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_vehicles_plate ON vehicles(plate);

CREATE TABLE IF NOT EXISTS trailers (
  id TEXT PRIMARY KEY,
  plate TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_trailers_plate ON trailers(plate);

CREATE TABLE IF NOT EXISTS trip_combos (
  driver_id TEXT NOT NULL DEFAULT '',
  carrier_id TEXT NOT NULL DEFAULT '',
  truck_id TEXT NOT NULL DEFAULT '',
  trailer_id TEXT NOT NULL DEFAULT '',
  last_used TEXT NOT NULL DEFAULT '',
  uses INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (driver_id, carrier_id, truck_id, trailer_id)
);
CREATE TABLE IF NOT EXISTS cities (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);
`);

/* Добавляем колонки-ссылки в существующую таблицу trips (для старых БД):
   CREATE TABLE IF NOT EXISTS их не добавит, поэтому проверяем PRAGMA table_info. */
(function addTripLinkColumns() {
  const cols = db.prepare('PRAGMA table_info(trips)').all().map(c => c.name);
  for (const c of ['driver_id', 'carrier_id', 'truck_id', 'trailer_id', 'unload_time']) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE trips ADD COLUMN ${c} TEXT NOT NULL DEFAULT '';`);
  }
})();

/* ============================== kv-хелперы (аналог PropertiesService) ============================== */

const kvGet = key => {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  return row ? row.value : null;
};

const kvSet = (key, value) => {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value === undefined || value === null ? '' : value));
};

/* Обёртка транзакции (аналог db.transaction в better-sqlite3). */
const tx = fn => {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* уже откатано */ }
    throw e;
  }
};

/* ============================== Миграция старых текстов рейсов в справочники ==============================
   Идемпотентна (безопасно запускать при каждом старте):
   1) для рейсов с текстом водителя/перевозчика/тягача/прицепа, но пустой ссылкой —
      нормализуем текст и INSERT OR IGNORE в справочник;
   2) находим id по нормализованному ключу и проставляем trips.*_id (текст НЕ трогаем);
   3) для рейсов со заполненными ссылками — INSERT OR IGNORE в trip_combos
      (дата = updated_at/created_at рейса, uses = 1; повторный запуск ничего не меняет).
   Финансы, статусы и тексты рейсов не изменяются. */
const migrateFleet = () => {
  const rows = db.prepare('SELECT id, driver, carrier, truck, trailer, created_at, updated_at FROM trips').all();
  if (!rows.length) return;

  const stamp = t => t.updated_at || t.created_at || '';

  const insDriver = db.prepare(
    "INSERT OR IGNORE INTO drivers (id, last, first, middle, phone, note, state, created_at) VALUES (?, ?, ?, ?, '', '', 'active', ?)");
  const selDriver = db.prepare(
    'SELECT id FROM drivers WHERE last = ? AND first = ? AND middle = ? AND phone = \'\'');
  const insCarrier = db.prepare(
    "INSERT OR IGNORE INTO carriers (id, name, inn, contacts, note, state, created_at) VALUES (?, ?, '', '', '', 'active', ?)");
  const selCarrier = db.prepare('SELECT id FROM carriers WHERE name = ?');
  const insVehicle = db.prepare(
    "INSERT OR IGNORE INTO vehicles (id, plate, brand, note, state, created_at) VALUES (?, ?, '', '', 'active', ?)");
  const selVehicle = db.prepare('SELECT id FROM vehicles WHERE plate = ?');
  const insTrailer = db.prepare(
    "INSERT OR IGNORE INTO trailers (id, plate, type, note, state, created_at) VALUES (?, ?, '', '', 'active', ?)");
  const selTrailer = db.prepare('SELECT id FROM trailers WHERE plate = ?');
  const setCol = {
    driver_id:  db.prepare("UPDATE trips SET driver_id  = ? WHERE id = ? AND driver_id  = ''"),
    carrier_id: db.prepare("UPDATE trips SET carrier_id = ? WHERE id = ? AND carrier_id = ''"),
    truck_id:   db.prepare("UPDATE trips SET truck_id   = ? WHERE id = ? AND truck_id   = ''"),
    trailer_id: db.prepare("UPDATE trips SET trailer_id = ? WHERE id = ? AND trailer_id = ''")
  };

  const normName = s => str(s).replace(/\s+/g, ' ');

  for (const t of rows) {
    if (str(t.driver)) {
      const fio = normFio(t.driver);
      const p = fio.split(' ');
      const last = p[0] || '', first = p[1] || '', middle = p.slice(2).join(' ') || '';
      insDriver.run(newId(), last, first, middle, stamp(t));
      const d = selDriver.get(last, first, middle);
      if (d) setCol.driver_id.run(d.id, t.id);
    }
    if (str(t.carrier)) {
      const name = normName(t.carrier);
      insCarrier.run(newId(), name, stamp(t));
      const c = selCarrier.get(name);
      if (c) setCol.carrier_id.run(c.id, t.id);
    }
    if (str(t.truck)) {
      const plate = normPlate(t.truck);
      if (plate) {
        insVehicle.run(newId(), plate, stamp(t));
        const v = selVehicle.get(plate);
        if (v) setCol.truck_id.run(v.id, t.id);
      }
    }
    if (str(t.trailer)) {
      const plate = normPlate(t.trailer);
      if (plate) {
        insTrailer.run(newId(), plate, stamp(t));
        const v = selTrailer.get(plate);
        if (v) setCol.trailer_id.run(v.id, t.id);
      }
    }
  }

  /* История комбинаций: заполняем по рейсам, у которых уже проставлены ссылки. */
  const linked = db.prepare("SELECT driver_id, carrier_id, truck_id, trailer_id, created_at, updated_at FROM trips WHERE driver_id != ''").all();
  if (linked.length) {
    const insCombo = db.prepare(
      'INSERT OR IGNORE INTO trip_combos (driver_id, carrier_id, truck_id, trailer_id, last_used, uses) VALUES (?, ?, ?, ?, ?, 1)');
    for (const t of linked) insCombo.run(t.driver_id, t.carrier_id, t.truck_id, t.trailer_id, stamp(t));
  }
};

tx(migrateFleet);

module.exports = { db, kvGet, kvSet, tx };
