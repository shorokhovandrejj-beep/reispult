'use strict';
/* ============================== SQLite: подключение и схема ==============================
   Используется встроенный в Node.js модуль node:sqlite (Node 22.5+),
   чтобы проект собирался на Windows без компиляторов и Visual Studio. */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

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

module.exports = { db, kvGet, kvSet, tx };
