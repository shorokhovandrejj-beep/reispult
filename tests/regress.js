'use strict';
/* ============================================================================
   RUTEMO — полная регрессия SaaS (этапы 1–9). Запуск:
     1) npm start  (в другом окне, на СВЕЖЕЙ тестовой базе)
     2) node tests/regress.js
   Порт берётся из переменной окружения PORT (по умолчанию 3000):
     PORT=3000 node tests/regress.js
   ВАЖНО: тесты создают две тестовые компании и меняют данные —
   запускать только на тестовой (свежей) базе, не на рабочей!
   ========================================================================== */
const PORT = process.env.PORT || 3000;
const BASE = 'http://127.0.0.1:' + PORT;
let PASS = 0, FAIL = 0; const fails = [];
function chk(name, cond, extra) {
  if (cond) { PASS++; console.log('PASS ' + name); }
  else { FAIL++; fails.push(name + (extra ? ' | ' + extra : '')); console.log('FAIL ' + name + (extra ? ' | ' + extra : '')); }
}
async function call(method, payload, cookie, ip) {
  const res = await fetch(BASE + '/api', {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, cookie ? { cookie } : {}, { 'x-forwarded-for': ip || '9.9.9.9' }),
    body: JSON.stringify({ method, payload: payload || {} })
  });
  const sc = res.headers.get('set-cookie') || '';
  const j = await res.json();
  let ck = cookie || null;
  const m = sc.match(/rutemo_session=([^;]*)/);
  if (m) ck = m[1] ? 'rutemo_session=' + m[1] : null;
  return { ok: !!j.ok, data: j.data, error: j.error || '', code: j.code || null, cookie: ck, sc };
}
const INN_A = '7707083893', INN_B = '7830002293';

(async () => {
  /* ============ 1. АВТОРИЗАЦИЯ И РЕГИСТРАЦИЯ (этап 4) ============ */
  let r = await call('authStatus');
  chk('authStatus: свежая БД без пользователей', r.ok && r.data.hasUsers === false, JSON.stringify(r.data));

  r = await call('authRegister', { company: 'Альфа', inn: '123', fio: 'Иван Иванов', email: 'a@t.ru', password: 'secret1', password2: 'secret1' });
  chk('регистрация: неверный ИНН отклонён', !r.ok && /ИНН/.test(r.error), r.error);
  r = await call('authRegister', { company: 'Альфа', inn: INN_A, fio: 'Иван Иванов', email: 'a@t.ru', password: 'abc', password2: 'abc' });
  chk('регистрация: короткий пароль отклонён', !r.ok && /короче/.test(r.error), r.error);

  r = await call('authRegister', { company: 'Альфа', inn: INN_A, fio: 'Иван Иванов', email: 'a@t.ru', password: 'secret1', password2: 'secret1' });
  chk('регистрация компании А (owner)', r.ok && !!r.cookie, r.error);
  chk('cookie сессии: HttpOnly', /HttpOnly/i.test(r.sc), r.sc);
  chk('cookie сессии: SameSite=Lax', /SameSite=Lax/i.test(r.sc), r.sc);
  chk('cookie сессии: срок 30 дней (Max-Age=2592000)', /Max-Age=2592000/.test(r.sc), r.sc);
  const ownerA = r.cookie;

  r = await call('authRegister', { company: 'Бета', inn: INN_B, fio: 'Х', email: 'a@t.ru', password: 'secret1', password2: 'secret1' });
  chk('регистрация: дубликат email отклонён', !r.ok && /уже зарегистрирован/.test(r.error), r.error);
  r = await call('authRegister', { company: 'Альфа2', inn: INN_A, fio: 'Х', email: 'a2@t.ru', password: 'secret1', password2: 'secret1' });
  chk('регистрация: дубликат ИНН отклонён', !r.ok && /уже зарегистрирован/.test(r.error), r.error);
  r = await call('authRegister', { company: 'Альфа2', inn: INN_B, fio: 'Х', email: 'a2@t.ru', password: 'secret1', password2: 'другой' });
  chk('регистрация: несовпадение паролей отклонено', !r.ok, r.error);

  r = await call('bootstrap', {}, null);
  chk('bootstrap без сессии запрещён', !r.ok && r.code === 'auth', r.error);

  r = await call('authMe', {}, ownerA);
  chk('authMe owner A', r.ok && r.data && r.data.user && /Иван/.test(r.data.user.fio || '') && r.data.user.role === 'owner', JSON.stringify(r.data).slice(0, 80));

  r = await call('authLogin', { email: 'a@t.ru', password: 'НЕВЕРНЫЙ' });
  chk('вход с неверным паролем отклонён', !r.ok);
  r = await call('authLogin', { email: 'a@t.ru', password: 'secret1' });
  chk('повторный вход owner A ок', r.ok && !!r.cookie, r.error);
  const ownerA2 = r.cookie;

  r = await call('authLogout', {}, ownerA2);
  chk('выход: cookie сброшена', r.ok && r.cookie === null, JSON.stringify(r).slice(0, 100));
  r = await call('authMe', {}, ownerA2);
  chk('после выхода сессия недействительна', !r.ok);
  r = await call('authLogin', { email: 'A@T.RU', password: 'secret1' });
  chk('вход: email без учёта регистра', r.ok && !!r.cookie, r.error);
  const A = r.cookie;

  /* ============ 2. ЗАЩИТА ОТ ПЕРЕБОРА (антибрут) ============ */
  for (let i = 0; i < 10; i++) r = await call('authLogin', { email: 'brut@t.ru', password: 'неверно' }, null, '7.7.7.7');
  chk('антибрут: 10 неудачных попыток считаются', !r.ok);
  r = await call('authLogin', { email: 'brut@t.ru', password: 'secret1' }, null, '7.7.7.7');
  chk('антибрут: 11-я попытка заблокирована (auth_locked)', !r.ok && r.code === 'auth_locked', r.error);
  r = await call('authForgot', { email: 'brut@t.ru' }, null, '7.7.7.7');
  chk('антибрут: восстановление пароля тоже заблокировано', !r.ok && r.code === 'auth_locked', r.error);
  r = await call('authLogin', { email: 'brut@t.ru', password: 'неверно' }, null, '6.6.6.6');
  chk('антибрут: заблокированный email не пускают и с другого IP', !r.ok && r.code === 'auth_locked', r.error + '/' + r.code);
  r = await call('authLogin', { email: 'fresh@t.ru', password: 'неверно' }, null, '6.6.6.6');
  chk('антибрут: другое email+IP не заблокированы (обычная ошибка входа)', !r.ok && r.code !== 'auth_locked', r.error + '/' + r.code);

  /* ============ 3. ДАННЫЕ КОМПАНИИ А ============ */
  r = await call('saveClient', { name: 'ООО Ромашка', emails: ['c1@x.ru'], deferral_days: 10 }, A);
  chk('создание клиента А', r.ok && !!r.data.id, r.error);
  const clientA = r.data && r.data.id;

  r = await call('createTrip', { fields: { client_id: clientA, from_city: 'Москва', to_city: 'Казань', load_date: '2025-01-15', unload_date: '2025-01-16', tariff: 50000 } }, A);
  chk('создание рейса А (номер авто)', r.ok && r.data.id && r.data.number !== undefined, r.error);
  const tripA = r.data && r.data.id, tripAnum = r.data && r.data.number;

  r = await call('getTrip', { id: tripA }, A);
  chk('getTrip возвращает рейс', r.ok && r.data.trip && r.data.trip.id === tripA, r.error);
  chk('getTrip: переходы из Черновика', r.ok && Array.isArray(r.data.transitions) && r.data.transitions.length > 0);

  r = await call('updateTrip', { id: tripA, fields: { tariff: 60000 } }, A);
  chk('updateTrip: тариф изменён', r.ok, r.error);
  r = await call('getTrip', { id: tripA }, A);
  chk('updateTrip: значение применилось', r.ok && Number(r.data.trip.tariff) === 60000, String(r.data && r.data.trip && r.data.trip.tariff));

  r = await call('createTrip', { fields: { client_id: clientA, from_city: 'Москва', to_city: 'Казань', load_date: '2025-01-15', unload_date: '2025-01-16' } }, A);
  chk('createTrip без тарифа отклонён (BASE_REQ)', !r.ok, r.error);

  r = await call('saveTask', { title: 'Позвонить клиенту', trip_id: tripA, due_date: '2025-01-14', note: 'уточнить адрес' }, A);
  chk('создание задачи', r.ok && !!r.data.id, r.error);
  const taskA = r.data && r.data.id;
  r = await call('toggleTask', { id: taskA, done: true }, A);
  chk('задача выполнена', r.ok, r.error);
  r = await call('toggleTask', { id: taskA, done: false }, A);
  chk('задача возвращена в работу', r.ok, r.error);
  r = await call('deleteTask', { id: taskA }, A);
  chk('задача удалена', r.ok, r.error);

  r = await call('addPayment', { trip_id: tripA, amount: '20 000', date: '2025-01-16' }, A);
  chk('платёж в черновике отклонён (guard)', !r.ok && /черновика/.test(r.error), r.error);
  r = await call('addPayment', { trip_id: tripA, amount: -5, date: '2025-01-16' }, A);
  chk('отрицательный платёж отклонён', !r.ok);

  r = await call('changeStatus', { id: tripA, to: 'Оплачен' }, A);
  chk('ручной перевод в «Оплачен» запрещён', !r.ok && /автоматически/.test(r.error), r.error);
  r = await call('changeStatus', { id: tripA, to: 'Несуществующий' }, A);
  chk('неизвестный статус отклонён', !r.ok);

  r = await call('finance', {}, A);
  chk('finance (отчёт) ок', r.ok, r.error);
  r = await call('citiesList', {}, A);
  chk('citiesList содержит города рейса', r.ok && JSON.stringify(r.data).indexOf('Казань') >= 0, r.error);

  /* ============ 4. ЖУРНАЛ ДЕЙСТВИЙ (этап 7) ============ */
  r = await call('journal', {}, A);
  chk('journal: формат {rows,actors,entities,total}', r.ok && Array.isArray(r.data.rows) && Array.isArray(r.data.actors) && Array.isArray(r.data.entities) && typeof r.data.total === 'number', JSON.stringify(r.data).slice(0, 100));
  const row0 = r.data.rows[0] || {};
  chk('journal: поля строки (at,actor,entity,action,field,old,nw)', ['at', 'actor', 'entity', 'action', 'field', 'old', 'nw'].every(k => k in row0), JSON.stringify(row0));
  chk('journal: total >= rows при лимите', r.ok && r.data.total >= r.data.rows.length);

  r = await call('journal', { q: 'вход в систему' }, A);
  chk('journal: пишется «вход в систему»', r.ok && r.data.rows.length >= 2, 'rows=' + r.data.rows.length);

  r = await call('backupNow', {}, A);
  chk('backupNow выполняется owner', r.ok, r.error);
  r = await call('journal', { entity: 'Настройки', action: 'резервная копия' }, A);
  chk('journal: резервная копия записана', r.ok && r.data.rows.length >= 1, JSON.stringify(r.data.rows[0] || {}).slice(0, 120));

  r = await call('journal', { entity: 'Задача' }, A);
  const ent = r.ok && r.data.rows.length && r.data.rows.every(x => x.entity === 'Задача');
  const acts = r.ok ? r.data.rows.map(x => x.action) : [];
  chk('journal: фильтр по сущности «Задача»', ent, 'rows=' + (r.data ? r.data.rows.length : 'x'));
  chk('journal: задачи — создание/выполнена/удаление', ['создание', 'выполнена', 'удаление'].every(a => acts.indexOf(a) >= 0), acts.join(','));

  r = await call('journal', { q: 'Ромашка' }, A);
  chk('journal: поиск по значению (клиент)', r.ok && r.data.rows.length >= 1, 'rows=' + r.data.rows.length);
  r = await call('journal', { q: '№' + tripAnum }, A);
  chk('journal: поиск по № рейса', r.ok && r.data.rows.length >= 1, 'rows=' + r.data.rows.length);

  r = await call('journal', { limit: 100 }, A);
  chk('journal: limit=100 применяется', r.ok && r.data.rows.length <= 100, 'rows=' + r.data.rows.length);
  r = await call('journal', { days: 7 }, A);
  const today = new Date(); const pad = n => (n < 10 ? '0' : '') + n;
  const from = today.getFullYear() + '-' + pad(today.getMonth() + 1) + '-' + pad(today.getDate()) + ' ' + pad(today.getHours()) + ':' + pad(today.getMinutes()) + ':' + pad(today.getSeconds());
  chk('journal: фильтр days=7 (все записи свежие)', r.ok && r.data.rows.every(x => x.at >= from), 'from=' + from);
  r = await call('journal', { actor: 'НЕСУЩЕСТВУЮЩИЙ' }, A);
  chk('journal: фильтр по несуществующему автору — пусто', r.ok && r.data.rows.length === 0);
  r = await call('journal', {}, A);
  chk('journal: фильтр по реальному автору — не пусто', r.ok && r.data.rows.length > 0 && r.data.actors.length > 0);

  /* ============ 5. РОЛИ И ПРАВА (этап 3) ============ */
  r = await call('rolesList', {}, A);
  chk('rolesList: 5 стандартных ролей', r.ok && r.data.roles.length === 5, r.error);
  const logistRole = r.ok && r.data.roles.find(x => x.key === 'logist');
  chk('роли: у логиста нет journal_view', logistRole && logistRole.perms.indexOf('journal_view') < 0);
  const adminRole = r.ok && r.data.roles.find(x => x.key === 'admin');
  chk('роли: у админа нет roles_manage', adminRole && adminRole.perms.indexOf('roles_manage') < 0);

  r = await call('saveRole', { name: 'Аудитор', perms: ['trips_view', 'journal_view'] }, A);
  chk('создание кастомной роли «Аудитор»', r.ok && !!r.data.key, r.error);
  const audKey = r.data && r.data.key;
  r = await call('saveRole', { name: 'Пустая', perms: [] }, A);
  chk('роль без прав отклонена', !r.ok, r.error);
  r = await call('saveRole', { name: 'Аудитор', perms: ['trips_view'] }, A);
  chk('дубликат имени роли отклонён', !r.ok, r.error);
  r = await call('saveRole', { key: 'owner', perms: ['trips_view'] }, A);
  chk('роль owner неизменяема', !r.ok, r.error);

  /* --- сотрудники: логист (этап 6) --- */
  r = await call('staffInvite', { email: 'logist@t.ru', fio: 'Пётр Логист', role: 'logist' }, A);
  chk('приглашение логиста (rtoken, не token)', r.ok && !!r.data.rtoken && !r.data.token, r.error);
  const invL = r.data && r.data.rtoken;
  r = await call('staffInviteInfo', { rtoken: invL });
  chk('staffInviteInfo публичен и показывает роль', r.ok && r.data.role === 'logist', r.error);
  r = await call('staffAcceptInvite', { rtoken: invL, password: 'logpass1', password2: 'logpass1' });
  chk('логист принял приглашение (авто-вход)', r.ok && !!r.cookie, r.error);
  const L = r.cookie;

  r = await call('bootstrap', {}, L);
  chk('логист: bootstrap ок', r.ok, r.error);
  r = await call('journal', {}, L);
  chk('логист: journal запрещён (forbidden)', !r.ok && r.code === 'forbidden', r.error);
  r = await call('staffList', {}, L);
  chk('логист: staffList запрещён', !r.ok && r.code === 'forbidden');
  r = await call('saveClient', { name: 'X', emails: ['x@x.ru'], deferral_days: 5 }, L);
  chk('логист: saveClient запрещён (clients_manage)', !r.ok && r.code === 'forbidden');
  r = await call('saveDriver', { fio: 'Смирнов Олег Петрович' }, L);
  chk('логист: saveDriver разрешён (dirs_manage)', r.ok, r.error);
  r = await call('createTrip', { fields: { client_id: clientA, from_city: 'Тверь', to_city: 'Бологое', load_date: '2025-02-01', unload_date: '2025-02-02', tariff: 10000 } }, L);
  chk('логист: создание рейса разрешено', r.ok, r.error);

  /* --- админ --- */
  r = await call('staffInvite', { email: 'admin@t.ru', fio: 'Анна Админ', role: 'admin' }, A);
  chk('приглашение админа', r.ok && !!r.data.rtoken, r.error);
  const r2 = await call('staffAcceptInvite', { rtoken: r.data.rtoken, password: 'admpass1', password2: 'admpass1' });
  chk('админ принял приглашение', r2.ok && !!r2.cookie, r2.error);
  const AD = r2.cookie;
  r = await call('journal', {}, AD);
  chk('админ: journal разрешён', r.ok && Array.isArray(r.data.rows));
  r = await call('rolesList', {}, AD);
  chk('админ: rolesList видит (staff_manage)', r.ok);
  r = await call('saveRole', { name: 'Хакер', perms: ['trips_view'] }, AD);
  chk('админ: saveRole запрещён (roles_manage)', !r.ok && r.code === 'forbidden');

  /* --- менеджер: клиенты да, финансы нет --- */
  r = await call('staffInvite', { email: 'mgr@t.ru', fio: 'Мария Менеджер', role: 'manager' }, A);
  const rm2 = await call('staffAcceptInvite', { rtoken: r.data.rtoken, password: 'mgrpass1', password2: 'mgrpass1' });
  chk('менеджер принял приглашение', rm2.ok && !!rm2.cookie, rm2.error);
  r = await call('saveClient', { name: 'Клиент от менеджера', emails: ['m@x.ru'], deferral_days: 3 }, rm2.cookie);
  chk('менеджер: saveClient разрешён (clients_manage)', r.ok, r.error);
  r = await call('dashboard', {}, rm2.cookie);
  chk('менеджер: dashboard запрещён (finance_view)', !r.ok && r.code === 'forbidden');
  r = await call('deleteTrip', { id: tripA }, rm2.cookie);
  chk('менеджер: deleteTrip запрещён (trips_delete)', !r.ok && r.code === 'forbidden');

  /* --- зритель: только просмотр --- */
  r = await call('staffInvite', { email: 'view@t.ru', fio: 'Василий Зритель', role: 'viewer' }, A);
  const rv = await call('staffAcceptInvite', { rtoken: r.data.rtoken, password: 'viewpass1', password2: 'viewpass1' });
  chk('зритель принял приглашение', rv.ok && !!rv.cookie, rv.error);
  r = await call('bootstrap', {}, rv.cookie);
  chk('зритель: просмотр рейсов разрешён', r.ok, r.error);
  r = await call('createTrip', { fields: { client_id: clientA, from_city: 'А', to_city: 'Б', load_date: '2025-04-01', unload_date: '2025-04-02', tariff: 1 } }, rv.cookie);
  chk('зритель: createTrip запрещён', !r.ok && r.code === 'forbidden');

  /* --- аудитор: кастомная роль --- */
  r = await call('staffInvite', { email: 'audit@t.ru', fio: 'Ольга Аудитор', role: audKey }, A);
  chk('приглашение аудитора', r.ok && !!r.data.rtoken, r.error);
  const r3 = await call('staffAcceptInvite', { rtoken: r.data.rtoken, password: 'audpass1', password2: 'audpass1' });
  chk('аудитор принял приглашение', r3.ok && !!r3.cookie, r3.error);
  const AU = r3.cookie;
  r = await call('journal', {}, AU);
  chk('аудитор: journal разрешён (journal_view)', r.ok && Array.isArray(r.data.rows));
  r = await call('createTrip', { fields: { client_id: clientA, from_city: 'А', to_city: 'Б', load_date: '2025-03-01', unload_date: '2025-03-02', tariff: 1 } }, AU);
  chk('аудитор: createTrip запрещён (нет trips_create)', !r.ok && r.code === 'forbidden');

  /* --- дубликаты, отклонение и обновление приглашений --- */
  r = await call('staffInvite', { email: 'logist@t.ru', fio: 'Дубль', role: 'logist' }, A);
  chk('дубликат email сотрудника отклонён', !r.ok);
  r = await call('staffInvite', { email: 'dup@t.ru', fio: 'Дубль', role: 'logist' }, A);
  chk('второе активное приглашение ок', r.ok, r.error);
  const invDup = r.data.rtoken;
  r = await call('staffInvite', { email: 'dup@t.ru', fio: 'Дубль2', role: 'logist' }, A);
  chk('дубликат email активного приглашения отклонён', !r.ok);
  r = await call('staffDeclineInvite', { rtoken: invDup });
  chk('приглашение отклонено (публично)', r.ok, r.error);
  r = await call('staffAcceptInvite', { rtoken: invDup, password: 'xxxxxx', password2: 'xxxxxx' });
  chk('отклонённое приглашение не принимается', !r.ok);

  r = await call('staffInvite', { email: 'resend@t.ru', fio: 'Ресаенд', role: 'viewer' }, A);
  const invOld = r.data.rtoken;
  r = await call('staffResendInvite', { rtoken: invOld }, A);
  chk('повторная выдача ссылки даёт новый токен', r.ok && r.data.rtoken && r.data.rtoken !== invOld, r.error);
  r = await call('staffAcceptInvite', { rtoken: invOld, password: 'xxxxxx', password2: 'xxxxxx' });
  chk('старая ссылка после обновления не работает', !r.ok);

  /* --- управление сотрудниками --- */
  r = await call('staffList', {}, A);
  chk('staffList: 6 сотрудников', r.ok && r.data.users.length === 6, 'users=' + (r.data ? r.data.users.length : 'x'));
  const logistUser = r.ok && r.data.users.find(u => u.email === 'logist@t.ru');
  const selfUser = r.ok && r.data.users.find(u => u.is_self);
  chk('staffList: is_self у владельца', !!selfUser);
  r = await call('staffUpdate', { id: logistUser.id, fio: 'Пётр Логистов', role: 'logist' }, A);
  chk('staffUpdate: ФИО изменено', r.ok, r.error);
  r = await call('staffUpdate', { id: selfUser.id, role: 'admin' }, A);
  chk('владельца нельзя лишить роли owner', !r.ok);
  r = await call('staffBlock', { id: selfUser.id }, A);
  chk('себя заблокировать нельзя', !r.ok);
  r = await call('staffBlock', { id: logistUser.id }, A);
  chk('логист заблокирован', r.ok, r.error);
  r = await call('bootstrap', {}, L);
  chk('сессия заблокированного недействительна', !r.ok);
  r = await call('staffUnblock', { id: logistUser.id }, A);
  chk('логист разблокирован', r.ok, r.error);
  r = await call('authLogin', { email: 'logist@t.ru', password: 'logpass1' });
  chk('разблокированный входит снова', r.ok && !!r.cookie, r.error);
  r = await call('staffDelete', { id: logistUser.id }, A);
  chk('сотрудник удалён', r.ok, r.error);
  r = await call('authLogin', { email: 'logist@t.ru', password: 'logpass1' });
  chk('после удаления вход невозможен', !r.ok);

  /* --- переопределение и сброс стандартной роли --- */
  r = await call('saveRole', { key: 'viewer', perms: ['trips_view', 'tasks_manage'] }, A);
  chk('переопределение стандартной роли viewer', r.ok, r.error);
  r = await call('rolesList', {}, A);
  const vw = r.ok && r.data.roles.find(x => x.key === 'viewer');
  chk('viewer теперь имеет tasks_manage', vw && vw.perms.indexOf('tasks_manage') >= 0);
  r = await call('deleteRole', { key: 'viewer' }, A);
  chk('сброс стандартной роли к стандартным правам', r.ok && r.data.reset === true, r.error);
  r = await call('rolesList', {}, A);
  const vw2 = r.ok && r.data.roles.find(x => x.key === 'viewer');
  chk('после сброса viewer снова без tasks_manage', vw2 && vw2.perms.indexOf('tasks_manage') < 0);
  r = await call('deleteRole', { key: audKey }, A);
  chk('кастомная роль с сотрудником не удаляется', !r.ok && /используется/.test(r.error), r.error);
  r = await call('deleteRole', { key: 'owner' }, A);
  chk('роль owner не удаляется', !r.ok);

  /* ============ 6. ИЗОЛЯЦИЯ КОМПАНИЙ (этап 2) ============ */
  r = await call('authRegister', { company: 'Бета', inn: INN_B, fio: 'Борис Бета', email: 'b@t.ru', password: 'secret1', password2: 'secret1' });
  chk('регистрация компании Б (owner)', r.ok && !!r.cookie, r.error);
  const B = r.cookie;

  r = await call('saveClient', { name: 'ООО Бета-Клиент', emails: ['bc@x.ru'], deferral_days: 5 }, B);
  chk('клиент компании Б создан', r.ok && !!r.data.id, r.error);
  const clientB = r.data.id;
  r = await call('createTrip', { fields: { client_id: clientB, from_city: 'Сочи', to_city: 'Ростов', load_date: '2025-01-20', unload_date: '2025-01-21', tariff: 30000 } }, B);
  chk('рейс компании Б создан', r.ok && !!r.data.id, r.error);
  const tripB = r.data.id;

  r = await call('bootstrap', {}, B);
  const bTrips = JSON.stringify(r.data && r.data.trips ? r.data.trips : r.data);
  chk('изоляция: у Б нет рейсов компании А', r.ok && bTrips.indexOf(tripA) < 0 && bTrips.indexOf('Ромашка') < 0);
  r = await call('bootstrap', {}, A);
  const aTrips = JSON.stringify(r.data && r.data.trips ? r.data.trips : r.data);
  chk('изоляция: у А нет рейсов компании Б', r.ok && aTrips.indexOf(tripB) < 0 && aTrips.indexOf('Бета-Клиент') < 0);

  r = await call('citiesList', {}, B);
  chk('изоляция: справочник городов Б без городов А', r.ok && JSON.stringify(r.data).indexOf('Казань') < 0, r.error);
  r = await call('citiesList', {}, A);
  chk('изоляция: справочник городов А без городов Б', r.ok && JSON.stringify(r.data).indexOf('Ростов') < 0, r.error);

  r = await call('journal', {}, B);
  const bJ = JSON.stringify(r.data.rows || []);
  chk('изоляция: журнал Б без записей А', r.ok && bJ.indexOf('Ромашка') < 0 && bJ.indexOf('Москва') < 0 && bJ.length > 2);

  r = await call('updateTrip', { id: tripA, fields: { tariff: 1 } }, B);
  chk('изоляция: Б не может править рейс А', !r.ok);
  r = await call('getTrip', { id: tripA }, B);
  chk('изоляция: Б не видит рейс А', !r.ok);
  r = await call('saveTask', { title: 'Чужая задача', trip_id: tripA }, B);
  chk('изоляция: Б не может привязать задачу к рейсу А', !r.ok);
  r = await call('addPayment', { trip_id: tripA, amount: 100, date: '2025-01-01' }, B);
  chk('изоляция: Б не может добавить платёж на рейс А', !r.ok);
  r = await call('staffList', {}, B);
  chk('изоляция: staffList Б видит только своих', r.ok && r.data.users.length === 1 && r.data.users[0].email === 'b@t.ru');
  r = await call('rolesList', {}, B);
  chk('изоляция: роли Б — свои 5 стандартных', r.ok && r.data.roles.length === 5);
  r = await call('journal', { q: 'Аудитор' }, B);
  chk('изоляция: в журнале Б нет сотрудников А', r.ok && r.data.rows.length === 0);
  r = await call('saveRole', { key: audKey, perms: ['trips_view'] }, B);
  chk('изоляция: Б не может править кастомную роль А', !r.ok);
  r = await call('dashboard', {}, B);
  chk('изоляция: финансы Б открываются без данных А', r.ok, r.error);

  /* ============ 7. ЛИЧНЫЙ КАБИНЕТ (этап 5) ============ */
  r = await call('companyInfo', {}, A);
  chk('companyInfo: данные компании А', r.ok && r.data.company && r.data.company.name === 'Альфа' && r.data.company.inn === INN_A, JSON.stringify(r.data).slice(0, 120));
  r = await call('saveCompany', { name: 'Альфа-Транс', inn: '12345', phone: '', email: '', address: '' }, A);
  chk('saveCompany: неверный ИНН отклонён', !r.ok);
  r = await call('saveCompany', { name: 'Альфа-Транс', inn: INN_A, phone: '+7 900 000-00-00', email: 'office@alpha.ru', address: 'г. Москва' }, A);
  chk('saveCompany: сохранение ок', r.ok, r.error);
  r = await call('companyInfo', {}, A);
  chk('saveCompany: изменения применились', r.ok && r.data.company && r.data.company.name === 'Альфа-Транс' && (r.data.company.phone || '').indexOf('+7') === 0);
  r = await call('journal', { q: 'Альфа-Транс' }, A);
  chk('journal: изменение компании записано', r.ok && r.data.rows.length >= 1);
  r = await call('changePassword', { current: 'НЕВЕРНЫЙ', password: 'newpass1', password2: 'newpass1' }, A);
  chk('смена пароля: неверный текущий отклонён', !r.ok);
  r = await call('changePassword', { current: 'secret1', password: 'newpass1', password2: 'разное' }, A);
  chk('смена пароля: несовпадение отклонено', !r.ok);
  r = await call('changePassword', { current: 'secret1', password: 'newpass1', password2: 'newpass1' }, A);
  chk('смена пароля ок', r.ok, r.error);
  r = await call('authLogin', { email: 'a@t.ru', password: 'newpass1' });
  chk('вход с новым паролем', r.ok && !!r.cookie, r.error);
  const A2 = r.cookie;
  r = await call('journal', { q: 'смена пароля' }, A2);
  chk('journal: смена пароля записана', r.ok && r.data.rows.length >= 1);
  r = await call('journal', {}, A2);
  chk('journal: актёры содержат владельца', r.ok && r.data.actors.length >= 1 && r.data.actors.some(a => /Иван/.test(a)), JSON.stringify(r.data.actors).slice(0, 120));

  /* ============ 8. ВОССТАНОВЛЕНИЕ ПАРОЛЯ ПО ССЫЛКЕ (этап 4, вариант А) ============ */
  r = await call('authForgot', { email: 'nobody@t.ru' }, null, '8.8.8.8');
  chk('восстановление: неизвестный email отклонён', !r.ok && /не найден/.test(r.error), r.error);
  r = await call('authForgot', { email: 'b@t.ru' });
  chk('восстановление: ссылка выдана (rtoken)', r.ok && !!r.data.rtoken, r.error);
  const rtok = r.data.rtoken;
  r = await call('authForgot', { email: 'b@t.ru' });
  chk('восстановление: повторный запрос возвращает ту же ссылку', r.ok && r.data.rtoken === rtok, r.error);
  r = await call('authReset', { token: rtok, password: 'bnewpass1', password2: 'другое' });
  chk('восстановление: несовпадение паролей отклонено', !r.ok);
  r = await call('authReset', { token: rtok, password: 'bnewpass1', password2: 'bnewpass1' });
  chk('восстановление: пароль изменён', r.ok, r.error);
  r = await call('authReset', { token: rtok, password: 'ещёраз1', password2: 'ещёраз1' });
  chk('восстановление: ссылка одноразовая', !r.ok);
  r = await call('authLogin', { email: 'b@t.ru', password: 'secret1' });
  chk('восстановление: старый пароль не работает', !r.ok);
  r = await call('authLogin', { email: 'b@t.ru', password: 'bnewpass1' });
  chk('восстановление: вход с новым паролем', r.ok && !!r.cookie, r.error);
  r = await call('journal', { q: 'сброс пароля по ссылке' }, r.cookie);
  chk('journal: сброс пароля по ссылке записан', r.ok && r.data.rows.length >= 1);

  /* ============ 9. HTML / МОБИЛЬНАЯ АДАПТАЦИЯ (этап 8) ============ */
  const html = await (await fetch(BASE + '/')).text();
  const checks = [
    ['viewport meta', 'name="viewport"'],
    ['мобильное меню bnav', 'class="bnav"'],
    ['раздел Журнал', 'v-journal'],
    ['кнопка Журнал в шапке', 'data-v="journal"'],
    ['журнал: кнопка CSV на всю ширину (мобайл)', '.jbar .btn{grid-column:1/-1}'],
    ['сотрудники: кнопки отдельной строкой (мобайл)', '.rrow{flex-wrap:wrap'],
    ['кабинет: перенос длинных значений (мобайл)', '.kv{flex-wrap:wrap}'],
    ['широкие таблицы: плавный скролл', '-webkit-overflow-scrolling:touch'],
    ['карточка рейса слайдом на мобайле', 'body.card-modal #card'],
    ['календарь на мобайле', '.mcal{display:grid'],
    ['модалки снизу на мобайле', '.ov{align-items:flex-end'],
    ['анти-зум iOS (input 16px)', 'input:not([type=checkbox]):not([type=hidden]),select,textarea{font-size:16px']
  ];
  checks.forEach(([name, frag]) => chk('HTML: ' + name, html.indexOf(frag) >= 0));
  chk('HTML: нет legacy-текста Apps Script', html.indexOf('запустите setup()') < 0);

  console.log('\n==== ИТОГ: ' + PASS + ' PASS / ' + FAIL + ' FAIL ====');
  if (fails.length) { console.log('Проваленные проверки:'); fails.forEach(f => console.log('  - ' + f)); }
  process.exit(FAIL ? 1 : 0);
})().catch(e => { console.error('CRASH:', e); process.exit(2); });
