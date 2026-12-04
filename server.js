'use strict';
/* ============================== Express-сервер: единый шлюз POST /api ============================== */

require('dotenv').config();
const path = require('path');
const express = require('express');

require('./db'); // открытие БД + создание схемы

const read = require('./src/api/read');
const trips = require('./src/api/trips');
const { delta } = require('./src/api/read');
const { AppError } = require('./src/apperror');

const app = express();
app.use(express.json({ limit: '2mb' }));

/* Диспетчер API. Аналог объекта API в Code.gs: один вход, методы добавляются по шагам миграции.
   write:true  — метод изменяет данные: включается идемпотентность по requestId (аналог CacheService)
   delta(...)  — какие сущности изменились, чтобы вернуть клиенту только их (аналог applyDelta) */
const API = {
  bootstrap:       { fn: read.bootstrap },
  getTrip:         { fn: read.getTrip },
  transitionCheck: { fn: trips.transitionCheck },

  createTrip:  { fn: trips.createTrip,  write: true, delta: (p, r) => ({ trips: [r.id], history: true }) },
  updateTrip:  { fn: trips.updateTrip,  write: true, delta: (p, r) => ({ trips: [r.id], history: true }) },
  changeStatus:{ fn: trips.changeStatus,write: true, delta: (p, r) => ({ trips: [r.id], history: true }) },
  deleteTrip:  { fn: trips.deleteTrip,  write: true, delta: (p, r) => ({ remove: [r.id], trash: true, tasks: true }) },
  restoreTrip: { fn: trips.restoreTrip, write: true, delta: (p, r) => ({ trips: [r.id], payments: true, history: true, trash: true, tasks: true }) },
  purgeTrip:   { fn: trips.purgeTrip,   write: true, delta: () => ({ trash: true, tasks: true }) },
  emptyTrash:  { fn: trips.emptyTrash,  write: true, delta: () => ({ trash: true, tasks: true }) }
};

const ok = data => ({ ok: true, data });
const fail = (error, missing = null, code = null) => ({ ok: false, error, missing, code });

/* Идемпотентность записей: повторный вызов с тем же requestId возвращает тот же результат
   (замена CacheService из GAS). Храним 10 минут. */
const reqCache = new Map();
const REQ_TTL = 10 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of reqCache) if (now - v.at > REQ_TTL) reqCache.delete(k);
}, 60 * 1000).unref();

app.post('/api', (req, res) => {
  const { method, payload, requestId } = req.body || {};
  const def = API[method];
  if (!def) return res.json(fail('Неизвестный метод: ' + method));
  try {
    let data;
    if (def.write) {
      const key = requestId ? method + ':' + requestId : null;
      if (key && reqCache.has(key)) {
        data = reqCache.get(key).data;
      } else {
        data = def.fn(payload || {}) || null;
        if (key) reqCache.set(key, { at: Date.now(), data });
        if (data && def.delta) data = Object.assign({}, data, { delta: delta(def.delta(payload || {}, data)) });
      }
    } else {
      data = def.fn(payload || {}) || null;
    }
    res.json(ok(data));
  } catch (e) {
    if (!(e instanceof AppError)) console.error('[api:' + method + ']', e.stack || e);
    res.json(fail(
      e instanceof AppError ? e.message : 'Внутренняя ошибка: ' + (e && e.message ? e.message : e),
      e instanceof AppError ? e.missing : null,
      e instanceof AppError ? e.code : null
    ));
  }
});

/* Напоминание сервера о поддерживаемых методах (для отладки). */
app.get('/api/methods', (req, res) => res.json(Object.keys(API)));

/* Статика (реальный UI появится в ШАГЕ 6). */
app.use(express.static(path.join(__dirname, 'public')));

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log('РейсПульт: http://localhost:' + PORT));
