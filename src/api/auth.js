'use strict';
/* ============================== Авторизация (ЭТАП 1 «Замки и фундамент») ==============================
   - Пароли: scrypt (встроенный node:crypto, без новых зависимостей), формат 'scrypt$salt$hash'.
   - Сессии: таблица sessions, токен 64 hex-символа, срок жизни 30 дней, cookie httpOnly.
   - Защита от перебора: таблица auth_attempts, 10 неудачных входов за 15 минут по email или IP -> блок.
   - Первый запуск: authSetup создаёт владельца первой компании (только пока users пуста). */

const crypto = require('crypto');
const { db, kvSet } = require('../../db');
const { str, newId, EMAIL_RE } = require('../util');
const { nowStr } = require('../dates');
const { AppError } = require('../apperror');
const journal = require('../journal');

/* ============================== Параметры ============================== */
const SESSION_DAYS = 30;          // срок жизни сессии
const MAX_ATTEMPTS = 10;          // максимум неудачных входов
const ATTEMPT_WINDOW_MIN = 15;    // за сколько минут
const MIN_PASS_LEN = 6;
const RESET_HOURS = 24;           // срок жизни ссылки восстановления пароля

/* ============================== SaaS ЭТАП 4: экраны входа ==============================
   - authRegister: самостоятельная регистрация новой компании (название, ИНН, ФИО, email, пароль).
     ИНН проверяется по контрольной цифре (10 цифр — юрлицо, 12 — ИП); email и ИНН уникальны.
   - authForgot / authReset: восстановление пароля по ссылке (вариант А — без почты,
     ссылку пользователь передаёт вручную; когда подключим SMTP — ссылка будет уходить письмом).
   - Регистрация/восстановление защищены той же защитой от перебора, что и вход. */

/* Проверка российского ИНН (контрольная цифра). */
function innValid(v) {
  const s = String(v || '').replace(/\D/g, '');
  const d = s.split('').map(Number);
  if (s.length === 10) {
    const c = ((2 * d[0] + 4 * d[1] + 10 * d[2] + 3 * d[3] + 5 * d[4] + 9 * d[5] + 4 * d[6] + 6 * d[7] + 8 * d[8]) % 11) % 10;
    return c === d[9];
  }
  if (s.length === 12) {
    const c1 = ((7 * d[0] + 2 * d[1] + 4 * d[2] + 10 * d[3] + 3 * d[4] + 5 * d[5] + 9 * d[6] + 4 * d[7] + 6 * d[8] + 8 * d[9]) % 11) % 10;
    const c2 = ((3 * d[0] + 7 * d[1] + 2 * d[2] + 4 * d[3] + 10 * d[4] + 3 * d[5] + 5 * d[6] + 9 * d[7] + 4 * d[8] + 6 * d[9] + 8 * d[10]) % 11) % 10;
    return c1 === d[10] && c2 === d[11];
  }
  return false;
}

/* Регистрация новой компании: создаёт компанию и пользователя-владельца, сразу выполняет вход. */
function authRegister(p) {
  cleanup();
  const ip = str(p._ip);
  const name = str(p.company).trim();
  const inn = String(p.inn || '').replace(/\D/g, '');
  const fio = str(p.fio).trim();
  const email = str(p.email).toLowerCase().trim();
  const pass = String(p.password || '');
  const pass2 = String(p.password2 || '');
  if (!name || name.length < 2) throw new AppError('Укажите название компании (минимум 2 символа).');
  if (!inn) throw new AppError('Укажите ИНН компании.');
  if (!innValid(inn)) throw new AppError('ИНН указан неверно: нужно 10 или 12 цифр, контрольная цифра не сходится.');
  if (!fio) throw new AppError('Укажите ФИО администратора.');
  if (!email || !EMAIL_RE.test(email)) throw new AppError('Укажите корректный email.');
  if (pass.length < MIN_PASS_LEN) throw new AppError('Пароль должен быть не короче ' + MIN_PASS_LEN + ' символов.');
  if (pass !== pass2) throw new AppError('Пароли не совпадают.');
  if (isLocked(ip, email)) throw new AppError('Слишком много попыток. Подождите ' + ATTEMPT_WINDOW_MIN + ' минут и попробуйте снова.', null, 'auth_locked');
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) throw new AppError('Пользователь с таким email уже зарегистрирован.');
  if (db.prepare('SELECT id FROM companies WHERE inn = ?').get(inn)) throw new AppError('Компания с таким ИНН уже зарегистрирована.');
  const cid = newId();
  db.prepare('INSERT INTO companies (id, name, inn, email, created_at) VALUES (?, ?, ?, ?, ?)').run(cid, name, inn, email, nowStr());
  const uid = newId();
  db.prepare('INSERT INTO users (id, company_id, email, pass_hash, fio, role, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(uid, cid, email, hashPassword(pass), fio, 'owner', 'active', nowStr());
  journal.setContext(cid, fio + ' (' + email + ')');
  journal.log('Компания', cid, '', 'Регистрация компании', [{ field: 'Название', old: '', nw: name }, { field: 'ИНН', old: '', nw: inn }]);
  return finishLogin(uid, 'register');
}

/* Запрос ссылки восстановления пароля. Возвращаем rtoken (НЕ «token» — это имя шлюз резервирует для сессионной cookie) — фронтенд соберёт из него ссылку. */
function authForgot(p) {
  cleanup();
  const email = str(p.email).toLowerCase().trim();
  const ip = str(p._ip);
  if (!email || !EMAIL_RE.test(email)) throw new AppError('Укажите корректный email.');
  if (isLocked(ip, email)) throw new AppError('Слишком много попыток. Подождите ' + ATTEMPT_WINDOW_MIN + ' минут и попробуйте снова.', null, 'auth_locked');
  const u = db.prepare("SELECT * FROM users WHERE email = ? AND state = 'active'").get(email);
  if (!u) {
    failAttempt(ip, email); /* не даём перебирать email частыми запросами */
    throw new AppError('Пользователь с таким email не найден.');
  }
  /* Уже есть действующая ссылка — возвращаем её же, чтобы не плодить токены */
  const old = db.prepare('SELECT token FROM password_resets WHERE user_id = ? AND used = 0 AND expires_at > ?').get(u.id, nowStr());
  if (old) return { sent: true, rtoken: old.token };
  const recent = db.prepare('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_at > ?').get(u.id, nowMinusWindow()).n;
  if (recent >= 3) throw new AppError('Слишком много запросов сброса. Подождите ' + ATTEMPT_WINDOW_MIN + ' минут.');
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO password_resets (token, user_id, created_at, expires_at, used) VALUES (?, ?, ?, ?, 0)')
    .run(token, u.id, nowStr(), tsOf(new Date(Date.now() + RESET_HOURS * 3600 * 1000)));
  return { sent: true, rtoken: token };
}

/* Установка нового пароля по токену из ссылки. */
function authReset(p) {
  const token = str(p.token);
  const pass = String(p.password || '');
  const pass2 = String(p.password2 || '');
  if (!token) throw new AppError('Ссылка недействительна.');
  if (pass.length < MIN_PASS_LEN) throw new AppError('Пароль должен быть не короче ' + MIN_PASS_LEN + ' символов.');
  if (pass !== pass2) throw new AppError('Пароли не совпадают.');
  const r = db.prepare('SELECT * FROM password_resets WHERE token = ?').get(token);
  if (!r || r.used || r.expires_at <= nowStr()) throw new AppError('Ссылка недействительна или устарела. Запросите новую.');
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(pass), r.user_id);
  /* ЭТАП 7: сброс пароля фиксируется в журнале */
  const ur = db.prepare('SELECT company_id, email, fio FROM users WHERE id = ?').get(r.user_id);
  if (ur) {
    journal.setContext(ur.company_id, ur.fio || ur.email);
    journal.log('Профиль', r.user_id, '', 'сброс пароля по ссылке', []);
    journal.setContext(null, null);
  }
  db.prepare('UPDATE password_resets SET used = 1 WHERE token = ?').run(token);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(r.user_id); /* все старые входы аннулируются */
  return { ok: true };
}

/* ============================== Пароли (scrypt) ============================== */
const hashPassword = pass => {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pass), salt, 64).toString('hex');
  return 'scrypt$' + salt + '$' + hash;
};

const verifyPassword = (pass, stored) => {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const hash = crypto.scryptSync(String(pass), parts[1], 64);
    return crypto.timingSafeEqual(hash, Buffer.from(parts[2], 'hex'));
  } catch (e) { return false; }
};

/* ============================== Сессии ============================== */
const pad2 = n => (n < 10 ? '0' : '') + n;
const tsOf = d => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
  + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());

/* Срок жизни новой сессии: 'yyyy-MM-dd HH:mm:ss' (сравнение строковое, как у всех дат проекта). */
const sessionExpiry = () => tsOf(new Date(Date.now() + SESSION_DAYS * 24 * 3600 * 1000));

/* Уборка: истёкшие сессии и старые попытки входа (лениво, при каждом входе). */
function cleanup() {
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(nowStr());
  db.prepare('DELETE FROM auth_attempts WHERE at <= ?').run(nowMinusWindow());
  db.prepare('DELETE FROM password_resets WHERE expires_at <= ?').run(nowStr());
}

/* Токен сессии -> {user, company} или null. */
function verifySession(token) {
  const t = str(token);
  if (!t) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(t);
  if (!s || s.expires_at <= nowStr()) { if (s) db.prepare('DELETE FROM sessions WHERE token = ?').run(t); return null; }
  const u = db.prepare("SELECT * FROM users WHERE id = ? AND state = 'active'").get(s.user_id);
  if (!u) return null;
  const c = db.prepare('SELECT * FROM companies WHERE id = ?').get(u.company_id);
  return { user: u, company: c || null };
}

const publicUser = u => ({ id: u.id, email: u.email, fio: u.fio, role: u.role, company_id: u.company_id,
  perms: u.role === 'owner' ? null : require('../permissions').rolePerms(u.company_id, u.role) });
const publicCompany = c => c ? { id: c.id, name: c.name, inn: c.inn, phone: c.phone, email: c.email, address: c.address, logo: c.logo } : null;

/* ============================== Первый запуск: владелец Компании №1 ============================== */
function authSetup(p) {
  cleanup();
  const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (n > 0) throw new AppError('Аккаунт уже создан. Войдите по email и паролю.', null, 'auth_exists');
  const email = str(p.email).toLowerCase();
  const pass = String(p.password || '');
  const fio = str(p.fio);
  if (!email || !EMAIL_RE.test(email)) throw new AppError('Укажите корректный email.');
  if (pass.length < MIN_PASS_LEN) throw new AppError('Пароль должен быть не короче ' + MIN_PASS_LEN + ' символов.');
  if (!fio) throw new AppError('Укажите ФИО владельца.');
  const company = db.prepare('SELECT * FROM companies ORDER BY created_at LIMIT 1').get()
    || (() => { const id = newId(); db.prepare('INSERT INTO companies (id, name, created_at) VALUES (?, ?, ?)').run(id, 'Моя компания', nowStr()); return db.prepare('SELECT * FROM companies WHERE id = ?').get(id); })();
  const uid = newId();
  db.prepare('INSERT INTO users (id, company_id, email, pass_hash, fio, role, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(uid, company.id, email, hashPassword(pass), fio, 'owner', 'active', nowStr());
  return finishLogin(uid, 'setup');
}

/* ============================== Вход ============================== */
function failAttempt(ip, email) {
  db.prepare('INSERT INTO auth_attempts (ip, email, ok, at) VALUES (?, ?, 0, ?)').run(ip || '', email || '', nowStr());
}

function isLocked(ip, email) {
  const n = db.prepare("SELECT COUNT(*) AS n FROM auth_attempts WHERE ok = 0 AND at > ? AND (email = ? OR ip = ?)")
    .get(nowMinusWindow(), email, ip).n;
  return n >= MAX_ATTEMPTS;
}

const nowMinusWindow = () => tsOf(new Date(Date.now() - ATTEMPT_WINDOW_MIN * 60 * 1000));

function finishLogin(userId, tag) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, userId, nowStr(), sessionExpiry());
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  const c = db.prepare('SELECT * FROM companies WHERE id = ?').get(u.company_id);
  kvSet('LAST_LOGIN', nowStr());
  return { token: token, user: publicUser(u), company: publicCompany(c), _tag: tag };
}

function authLogin(p) {
  cleanup();
  const email = str(p.email).toLowerCase();
  const pass = String(p.password || '');
  const ip = str(p._ip);
  if (isLocked(ip, email)) throw new AppError('Слишком много неудачных попыток входа. Подождите ' + ATTEMPT_WINDOW_MIN + ' минут и попробуйте снова.', null, 'auth_locked');
  const u = email ? db.prepare('SELECT * FROM users WHERE email = ?').get(email) : null;
  if (!u || u.state !== 'active' || !verifyPassword(pass, u.pass_hash)) {
    failAttempt(ip, email);
    throw new AppError('Неверный email или пароль.', null, 'auth_bad');
  }
  db.prepare("DELETE FROM auth_attempts WHERE email = ? OR ip = ?").run(email, ip);
  /* ЭТАП 7: вход в систему фиксируется в журнале (контекст вручную — это публичный метод без сессии) */
  journal.setContext(u.company_id, u.fio || u.email);
  journal.log('Профиль', u.id, '', 'вход в систему', []);
  journal.setContext(null, null);
  return finishLogin(u.id, 'login');
}

/* ============================== Выход ============================== */
function authLogout(p) {
  const t = str(p._token);
  if (t) db.prepare('DELETE FROM sessions WHERE token = ?').run(t);
  return { ok: true };
}

/* ============================== Статус (публичный) ============================== */
function authStatus() {
  const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  return { hasUsers: n > 0 };
}

function authMe(p) {
  const s = verifySession(str(p._token));
  /* Наружу отдаём только публичные поля пользователя (без хеша пароля) + права роли */
  return s ? { user: publicUser(s.user), company: publicCompany(s.company) } : null;
}

module.exports = { hashPassword, verifyPassword, verifySession, authSetup, authLogin, authLogout, authStatus, authMe, authRegister, authForgot, authReset, innValid, publicUser, publicCompany, finishLogin };
