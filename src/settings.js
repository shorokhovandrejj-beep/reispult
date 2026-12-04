'use strict';
/* ============================== Настройки (чтение; аналог getSettings_) ==============================
   Хранятся в kv: SETTINGS (JSON), HOLIDAYS (JSON). Запись появится в ШАГЕ 4. */

const { db, kvGet } = require('../db');
const { safeJson } = require('./dates');

function getSettings() {
  const raw = safeJson(kvGet('SETTINGS') || '{}');
  const h = safeJson(kvGet('HOLIDAYS') || '{}');
  return {
    backupOn: !!raw.backupOn, summaryOn: !!raw.summaryOn, summaryEmail: raw.summaryEmail || '',
    summaryTime: raw.summaryTime || '06:40', summarySkipOff: raw.summarySkipOff !== false,
    signature: raw.signature || '', timezone: 'UTC+3 (МСК)',
    holidays: { off: (h.off || []).slice().sort(), on: (h.on || []).slice().sort() }
  };
}

function getLastUi() {
  const row = db.prepare('SELECT data FROM ui_state WHERE id = 1').get();
  if (!row) return null;
  try { return JSON.parse(row.data); } catch (e) { return null; }
}

module.exports = { getSettings, getLastUi };
