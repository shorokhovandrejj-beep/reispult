'use strict';
/* ============================== Даты и время (перенос из Code.gs) ==============================
   Часовой пояс приложения — Europe/Moscow (из .env, APP_TZ).
   Даты хранятся строками 'yyyy-MM-dd', метки времени 'yyyy-MM-dd HH:mm:ss'. */

const dtfDate = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' });
const dtfDT = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
});

/* parts API: {year, month, day, hour, minute, second} как строки. */
const partsOf = (dtf, d) => {
  const o = {};
  for (const p of dtf.formatToParts(d)) if (p.type !== 'literal') o[p.type] = p.value;
  return o;
};

const todayStr = () => {
  const p = partsOf(dtfDate, new Date());
  return `${p.year}-${p.month}-${p.day}`;
};

const nowStr = () => {
  const p = partsOf(dtfDT, new Date());
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
};

const pad_ = n => (n < 10 ? '0' : '') + n;

const addDays = (ds, n) => {
  const d = new Date(ds + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const endOfMonth = ym => {
  const p = ym.split('-').map(Number);
  return ym + '-' + pad_(new Date(Date.UTC(p[0], p[1], 0)).getUTCDate());
};

const shiftMonth = (ym, delta) => {
  const p = ym.split('-').map(Number), d = new Date(Date.UTC(p[0], p[1] - 1 + delta, 1));
  return d.getUTCFullYear() + '-' + pad_(d.getUTCMonth() + 1);
};

const safeJson = (s, fallback) => { try { return JSON.parse(s); } catch (e) { return fallback === undefined ? {} : fallback; } };

/* ============================== Рабочие дни и праздники ==============================
   Праздники лежат в kv (HOLIDAYS), формат {"off":["yyyy-MM-dd"],"on":["yyyy-MM-dd"]}.
   kvGet передаётся параметром, чтобы избежать циклической зависимости с db. */

/* Кэш праздников ПОКОМПАННЫЙ (multi-tenant): HOL_[key] — распарсенный набор для ключа kv.
   resetHolidaysCache() сбрасывает весь кэш (вызывается при сохранении настроек компании). */
let HOL_ = {};
const resetHolidaysCache = () => { HOL_ = {}; };

const makeWorkdayFns = (kvGet, key) => {
  const k = key || 'HOLIDAYS';
  const isWorkDay = ds => {
    if (!HOL_[k]) {
      const raw = safeJson(kvGet(k) || '{}');
      HOL_[k] = { off: {}, on: {} };
      (raw.off || []).forEach(d => { HOL_[k].off[d] = true; });
      (raw.on || []).forEach(d => { HOL_[k].on[d] = true; });
    }
    if (HOL_[k].on[ds]) return true;
    if (HOL_[k].off[ds]) return false;
    const w = new Date(ds + 'T00:00:00Z').getUTCDay();
    return w !== 0 && w !== 6;
  };
  const addWorkDays = (ds, n) => {
    let cur = ds, left = n;
    while (left > 0) {
      cur = addDays(cur, 1);
      if (isWorkDay(cur)) left--;
    }
    return cur;
  };
  const countWork = (from, to) => {
    let c = 0, cur = from, guard = 0;
    while (cur <= to && guard++ < 4000) { if (isWorkDay(cur)) c++; cur = addDays(cur, 1); }
    return c;
  };
  const workDays = (ym, upTo) => {
    const end = endOfMonth(ym);
    return countWork(ym + '-01', upTo && upTo < end ? upTo : end);
  };
  return { isWorkDay, addWorkDays, countWork, workDays };
};

module.exports = {
  todayStr, nowStr, addDays, endOfMonth, shiftMonth, safeJson,
  makeWorkdayFns, resetHolidaysCache
};
