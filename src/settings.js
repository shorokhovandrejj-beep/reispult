'use strict';
/* ============================== Настройки (чтение; аналог getSettings_) ==============================
   Хранятся в kv ПОКОМПАННО: 'SETTINGS:<company_id>', 'HOLIDAYS:<company_id>'.
   Для старых БД, где ключи компании ещё не созданы, — fallback на legacy 'SETTINGS'/'HOLIDAYS'. */

const { db, kvGet } = require('../db');
const { safeJson } = require('./dates');

function getSettings(cid) {
  const sKey = cid ? 'SETTINGS:' + cid : 'SETTINGS';
  const hKey = cid ? 'HOLIDAYS:' + cid : 'HOLIDAYS';
  let rawS = kvGet(sKey);
  let rawH = kvGet(hKey);
  if (rawS === null) rawS = kvGet('SETTINGS');
  if (rawH === null) rawH = kvGet('HOLIDAYS');
  const raw = safeJson(rawS || '{}');
  const h = safeJson(rawH || '{}');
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
