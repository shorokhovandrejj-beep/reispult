'use strict';
/* ============================== Express-сервер: единый шлюз POST /api ============================== */

require('dotenv').config();
const path = require('path');
const express = require('express');

require('./db'); // открытие БД + создание схемы

const { STATUSES, CATEGORIES, LABELS, FLOW, BACK } = require('./src/constants');

const app = express();
app.use(express.json({ limit: '2mb' }));

/* Диспетчер API. Аналог объекта API в Code.gs: один вход, методы добавляются по шагам миграции. */
const API = {
  bootstrap: {
    fn: () => {
      /* Заглушка ШАГА 1: структура снапшота та же, что в bootstrap_() Code.gs.
         Наполняется реальными данными в ШАГЕ 2. */
      const trans = {}, reqMap = {};
      STATUSES.forEach(st => { trans[st] = []; reqMap[st] = {}; });
      return {
        today: new Date().toISOString().slice(0, 10),
        labels: LABELS, statuses: STATUSES, categories: CATEGORIES,
        trips: [], trash: [], clients: [], logists: [], filters: [],
        payments: [], history: [], tasks: [],
        trans, reqMap,
        settings: { backupOn: false, summaryOn: false, summaryEmail: '', summaryTime: '06:40',
          summarySkipOff: true, signature: '', timezone: 'UTC+3 (МСК)', holidays: { off: [], on: [] } },
        lastUi: null
      };
    }
  }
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
    console.error('[api:' + method + ']', e.stack || e);
    res.json(fail('Внутренняя ошибка: ' + (e && e.message ? e.message : e)));
  }
});

/* Напоминание сервера о поддерживаемых методах (для отладки). */
app.get('/api/methods', (req, res) => res.json(Object.keys(API)));

/* Статика (реальный UI появится в ШАГЕ 6). */
app.use(express.static(path.join(__dirname, 'public')));

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log('РейсПульт: http://localhost:' + PORT));
