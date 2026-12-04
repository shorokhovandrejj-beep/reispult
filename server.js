'use strict';
/* ============================== Express-сервер: единый шлюз POST /api ============================== */

require('dotenv').config();
const path = require('path');
const express = require('express');

require('./db'); // открытие БД + создание схемы

const { bootstrap, getTrip, AppError } = require('./src/api/read');

const app = express();
app.use(express.json({ limit: '2mb' }));

/* Диспетчер API. Аналог объекта API в Code.gs: один вход, методы добавляются по шагам миграции. */
const API = {
  bootstrap: { fn: bootstrap },
  getTrip:   { fn: getTrip }
};

const ok = data => ({ ok: true, data });
const fail = (error, missing = null, code = null) => ({ ok: false, error, missing, code });

app.post('/api', (req, res) => {
  const { method, payload } = req.body || {};
  const def = API[method];
  if (!def) return res.json(fail('Неизвестный метод: ' + method));
  try {
    const data = def.fn(payload || {}) || null;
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
