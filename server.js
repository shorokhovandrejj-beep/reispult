'use strict';
/* ============================== Express-сервер: единый шлюз POST /api ============================== */

require('dotenv').config();
const path = require('path');
const os = require('os');
const express = require('express');

require('./db'); // открытие БД + создание схемы

const read = require('./src/api/read');
const trips = require('./src/api/trips');
const payments = require('./src/api/payments');
const tasks = require('./src/api/tasks');
const dirs = require('./src/api/dirs');
const reports = require('./src/api/reports');
const fleet = require('./src/api/fleet');
const cities = require('./src/api/cities');
const auth = require('./src/api/auth');
const roles = require('./src/api/roles');
const cabinet = require('./src/api/cabinet'); /* SaaS этап 5 */
const staff = require('./src/api/staff');     /* SaaS этап 6 */
const imp = require('./src/api/import');      /* импорт из Excel (клиенты) */
const { delta } = require('./src/api/read');
const { AppError } = require('./src/apperror');
const journal = require('./src/journal');
const { hasPermAny } = require('./src/permissions');

/* ============================== SaaS ЭТАП 3: СТОРОЖ ПРАВ ==============================
   Метод API -> требуемое право (строка) или массив «хотя бы одно». Проверяется по сессии.
   Роль owner всегда проходит; остальные — по матрице роли компании (src/permissions.js).
   Метода нет в списке — требуется только вход (как раньше). */
const METHOD_PERM = {
  bootstrap: 'trips_view', getTrip: 'trips_view', transitionCheck: 'trips_view', tripLog: 'trips_view',
  citiesList: 'trips_view', driverCombos: 'trips_view',
  createTrip: 'trips_create', updateTrip: 'trips_edit', changeStatus: 'trips_edit',
  deleteTrip: 'trips_delete', restoreTrip: 'trips_delete', purgeTrip: 'trips_delete', emptyTrash: 'trips_delete',
  saveClient: 'clients_manage',
  saveLogist: 'dirs_manage', saveFilter: 'dirs_manage', deleteFilter: 'dirs_manage',
  saveDriver: 'dirs_manage', saveCarrier: 'dirs_manage', saveVehicle: 'dirs_manage', saveTrailer: 'dirs_manage',
  saveTask: 'tasks_manage', toggleTask: 'tasks_manage', deleteTask: 'tasks_manage',
  savePlan: 'settings_manage', savePlans: 'settings_manage',
  saveSettings: 'settings_manage', settingsInfo: 'settings_manage', backupNow: 'settings_manage',
  addPayment: 'payments_add', updatePayment: 'payments_edit', deletePayment: 'payments_edit',
  dashboard: 'finance_view', analytics: 'finance_view', finance: 'finance_view',
  reminder: 'finance_view', unpaidDigest: 'finance_view', summaryPreview: 'finance_view', sendSummaryNow: 'settings_manage',
  journal: 'journal_view',
  saveCompany: 'settings_manage', /* SaaS этап 5: карточку компании правит владелец/админ (companyInfo и changePassword — только вход) */
  rolesList: ['roles_manage', 'staff_manage'], saveRole: 'roles_manage', deleteRole: 'roles_manage',
  /* SaaS этап 6: сотрудники (просмотр/приглашение/управление — право staff_manage) */
  staffList: 'staff_manage', staffInvite: 'staff_manage', staffUpdate: 'staff_manage',
  staffBlock: 'staff_manage', staffUnblock: 'staff_manage', staffDelete: 'staff_manage',
  staffCancelInvite: 'staff_manage', staffResendInvite: 'staff_manage',
  /* Импорт из Excel: клиенты и логисты (право как у соответствующего справочника) */
  importTemplate: 'clients_manage', importCheck: 'clients_manage', importCommit: 'clients_manage',
  logistTemplate: 'dirs_manage', logistCheck: 'dirs_manage', logistCommit: 'dirs_manage',
  tripTemplate: 'trips_create', tripCheck: 'trips_create', tripCommit: 'trips_create',
  importHistory: ['clients_manage', 'dirs_manage']
};

const app = express();
/* 8mb: обычные запросы — килобайты, но импорт из Excel передаёт файл в base64 (до 5 МБ ≈ 6,7 МБ в base64) */
app.use(express.json({ limit: '8mb' }));

/* Диспетчер API. Аналог объекта API в Code.gs: один вход, методы добавляются по шагам миграции.
   write:true  — метод изменяет данные: включается идемпотентность по requestId (аналог CacheService)
   delta(...)  — какие сущности изменились, чтобы вернуть клиенту только их (аналог applyDelta) */
/* ============================== SaaS ЭТАП 1: замки (авторизация) ==============================
   Публичные методы доступны без входа; все остальные требуют валидную сессию (cookie rutemo_session).
   Компания пользователя определяется ТОЛЬКО по сессии на сервере (никогда из запроса). */
const PUBLIC_METHODS = { authSetup: 1, authLogin: 1, authStatus: 1, authRegister: 1, authForgot: 1, authReset: 1, /* SaaS этап 6 */ staffInviteInfo: 1, staffAcceptInvite: 1, staffDeclineInvite: 1 };
const COOKIE_NAME = 'rutemo_session';
const COOKIE_MAX_AGE = 30 * 24 * 3600; // 30 дней, синхронно с SESSION_DAYS в auth.js

const parseCookies = req => {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
};

const API = {
  /* --- публичные (вход без сессии) --- */
  authSetup:  { fn: auth.authSetup,  pub: true },
  authLogin:  { fn: auth.authLogin,  pub: true },
  authStatus: { fn: auth.authStatus, pub: true },
  authRegister: { fn: auth.authRegister, pub: true, write: true }, /* SaaS этап 4 */
  authForgot:   { fn: auth.authForgot,   pub: true },
  authReset:    { fn: auth.authReset,    pub: true, write: true },
  authLogout: { fn: auth.authLogout, write: true },
  authMe:     { fn: auth.authMe },

  /* --- SaaS этап 5: личный кабинет --- */
  companyInfo:   { fn: cabinet.companyInfo },
  saveCompany:   { fn: cabinet.saveCompany, write: true },
  changePassword:{ fn: cabinet.changePassword, write: true },

  bootstrap:       { fn: read.bootstrap },
  getTrip:         { fn: read.getTrip },
  transitionCheck: { fn: trips.transitionCheck },

  createTrip:  { fn: trips.createTrip,  write: true, delta: (p, r) => ({ trips: [r.id], history: true, cities: true }) },
  updateTrip:  { fn: trips.updateTrip,  write: true, delta: (p, r) => ({ trips: [r.id], history: true, cities: true }) },
  changeStatus:{ fn: trips.changeStatus,write: true, delta: (p, r) => ({ trips: [r.id], history: true }) },
  deleteTrip:  { fn: trips.deleteTrip,  write: true, delta: (p, r) => ({ remove: [r.id], trash: true, tasks: true }) },
  restoreTrip: { fn: trips.restoreTrip, write: true, delta: (p, r) => ({ trips: [r.id], payments: true, history: true, trash: true, tasks: true }) },
  purgeTrip:   { fn: trips.purgeTrip,   write: true, delta: () => ({ trash: true, tasks: true }) },
  emptyTrash:  { fn: trips.emptyTrash,  write: true, delta: () => ({ trash: true, tasks: true }) },

  addPayment:    { fn: payments.addPayment,    write: true, delta: (p, r) => ({ trips: [r.trip_id], payments: true, history: true }) },
  updatePayment: { fn: payments.updatePayment, write: true, delta: (p, r) => ({ trips: [r.trip_id], payments: true, history: true }) },
  deletePayment: { fn: payments.deletePayment, write: true, delta: (p, r) => ({ trips: [r.trip_id], payments: true, history: true }) },

  saveTask:   { fn: tasks.saveTask,   write: true, delta: () => ({ tasks: true }) },
  toggleTask: { fn: tasks.toggleTask, write: true },
  deleteTask: { fn: tasks.deleteTask, write: true, delta: () => ({ tasks: true }) },

  saveClient:   { fn: dirs.saveClient,   write: true, delta: (p, r) => ({ clients: true, clientTrips: r.id }) },
  saveLogist:   { fn: dirs.saveLogist,   write: true, delta: (p, r) => ({ logists: true, logistTrips: r.id }) },
  savePlan:     { fn: dirs.savePlan,     write: true },
  savePlans:    { fn: dirs.savePlans,    write: true },
  saveFilter:   { fn: dirs.saveFilter,   write: true, delta: () => ({ filters: true }) },
  deleteFilter: { fn: dirs.deleteFilter, write: true, delta: () => ({ filters: true }) },
  saveSettings: { fn: dirs.saveSettings, write: true },
  saveLastUi:   { fn: dirs.saveLastUi,   write: true },
  settingsInfo: { fn: dirs.settingsInfo },

  saveDriver:   { fn: fleet.saveDriver,   write: true, delta: () => ({ drivers: true }) },
  saveCarrier:  { fn: fleet.saveCarrier,  write: true, delta: () => ({ carriers: true }) },
  saveVehicle:  { fn: fleet.saveVehicle,  write: true, delta: () => ({ vehicles: true }) },
  saveTrailer:  { fn: fleet.saveTrailer,  write: true, delta: () => ({ trailers: true }) },
  driverCombos: { fn: fleet.driverCombos },
  citiesList:   { fn: cities.citiesList },

  rolesList:  { fn: roles.rolesList },
  saveRole:   { fn: roles.saveRole,   write: true },
  deleteRole: { fn: roles.deleteRole, write: true },

  /* --- SaaS этап 6: сотрудники и приглашения --- */
  staffList:          { fn: staff.staffList },
  staffInvite:        { fn: staff.staffInvite,         write: true },
  staffInviteInfo:    { fn: staff.staffInviteInfo,     pub: true },
  staffAcceptInvite:  { fn: staff.staffAcceptInvite,   pub: true, write: true },
  staffDeclineInvite: { fn: staff.staffDeclineInvite,  pub: true, write: true },
  staffCancelInvite:  { fn: staff.staffCancelInvite,   write: true },
  staffResendInvite:  { fn: staff.staffResendInvite,   write: true },

  /* --- Импорт из Excel: клиенты и логисты --- */
  importTemplate: { fn: imp.clientTemplate },
  importCheck:    { fn: imp.clientCheck },
  importCommit:   { fn: imp.clientCommit, write: true, delta: () => ({ clients: true }) },
  logistTemplate: { fn: imp.logistTemplate },
  logistCheck:    { fn: imp.logistCheck },
  logistCommit:   { fn: imp.logistCommit, write: true, delta: () => ({ logists: true }) },
  tripTemplate:   { fn: imp.tripTemplate },
  tripCheck:      { fn: imp.tripCheck },
  tripCommit:     { fn: imp.tripCommit, write: true, delta: (p, r) => ({ trips: r.ids || [], cities: true }) },
  importHistory:  { fn: imp.importHistory },
  staffUpdate:        { fn: staff.staffUpdate,         write: true },
  staffBlock:         { fn: staff.staffBlock,          write: true },
  staffUnblock:       { fn: staff.staffUnblock,        write: true },
  staffDelete:        { fn: staff.staffDelete,         write: true },

  dashboard:      { fn: reports.dashboard },
  analytics:      { fn: reports.analytics },
  finance:        { fn: reports.finance },
  tripLog:        { fn: reports.tripLog },
  journal:        { fn: reports.journal },
  reminder:       { fn: reports.reminder },
  unpaidDigest:   { fn: reports.unpaidDigest },
  summaryPreview: { fn: reports.summaryPreview },
  sendSummaryNow: { fn: reports.sendSummaryNow },
  backupNow:      { fn: reports.backupNow }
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

app.post('/api', async (req, res) => { /* async: методы импорта из Excel читают файл асинхронно */
  const { method, payload, requestId } = req.body || {};
  const def = API[method];
  if (!def) return res.json(fail('Неизвестный метод: ' + method));
  try {
    /* --- замок: сессия из cookie --- */
    const token = parseCookies(req)[COOKIE_NAME] || '';
    const sess = token ? auth.verifySession(token) : null;
    if (!def.pub && !sess) throw new AppError('Требуется вход.', null, 'auth');
    /* --- замок 2 (SaaS этап 2): клиенту запрещено передавать служебные _ключи — вырезаем; ---
       --- затем сервер САМ инжектирует контекст компании/пользователя ИЗ СЕССИИ.           --- */
    const p = Object.assign({}, payload || {});
    Object.keys(p).forEach(k => { if (k.charAt(0) === '_') delete p[k]; });
    if (sess) {
      /* --- замок 3 (SaaS этап 3): сторож прав — право метода проверяется по роли из сессии --- */
      const need = METHOD_PERM[method];
      if (need && !hasPermAny(sess.user, need)) throw new AppError('Недостаточно прав для этого действия.', null, 'forbidden');
      p._token = token;
      p._ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      p._companyId = sess.user.company_id;
      p._userId = sess.user.id;
      p._role = sess.user.role;
      journal.setContext(sess.user.company_id, sess.user.fio || sess.user.email);
    }
    if (def.fn === auth.authLogin || def.fn === auth.authRegister || def.fn === auth.authForgot) p._ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const cid = sess ? sess.user.company_id : null;
    let data;
    if (def.write) {
      const key = requestId ? method + ':' + requestId : null;
      if (key && reqCache.has(key)) {
        data = reqCache.get(key).data;
      } else {
        data = await def.fn(p) || null;
        if (key) reqCache.set(key, { at: Date.now(), data });
        if (data && def.delta) data = Object.assign({}, data, { delta: delta(def.delta(payload || {}, data), cid) });
      }
    } else {
      data = await def.fn(p) || null;
    }
    /* выдача cookie при входе / создании аккаунта; сброс при выходе */
    if (data && data.token) {
      res.setHeader('Set-Cookie', COOKIE_NAME + '=' + data.token + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + COOKIE_MAX_AGE);
      delete data.token;
    } else if (method === 'authLogout') {
      res.setHeader('Set-Cookie', COOKIE_NAME + '=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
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
/* 0.0.0.0 — сервер отвечает и на локальном компьютере, и по IP в локальной сети Wi-Fi
   (можно открыть с телефона и тестировать мобильную версию).
   При необходимости закрыть только для своего ПК: APP_HOST=127.0.0.1 в .env. */
const HOST = process.env.APP_HOST || '0.0.0.0';
/* Понятное сообщение, если порт занят (обычно — уже запущена другая копия RUTEMO) */
app.listen(PORT, HOST, () => {
  console.log('RUTEMO: http://localhost:' + PORT);
  const nets = os.networkInterfaces();
  Object.values(nets).flat().filter(n => n && n.family === 'IPv4' && !n.internal).forEach(n =>
    console.log('RUTEMO с телефона (тот же Wi-Fi): http://' + n.address + ':' + PORT));
}).on('error', e => {
  if (e && e.code === 'EADDRINUSE') {
    console.error('\nНе удалось запустить RUTEMO: порт ' + PORT + ' уже занят.');
    console.error('Почти всегда это значит, что RUTEMO уже работает — просто откройте в браузере http://localhost:' + PORT + '.');
    console.error('Если нужно перезапустить: закройте старое окно сервера (или в Диспетчере задач завершите задачу "Node.js"), затем снова npm start.');
    console.error('Если порт занят другой программой — укажите свободный порт в файле .env строкой PORT=3001.');
    process.exit(1);
  }
  throw e;
});
