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

/* ============================== Параметры ============================== */
const SESSION_DAYS = 30;          // срок жизни сессии
const MAX_ATTEMPTS = 10;          // максимум неудачных входов
const ATTEMPT_WINDOW_MIN = 15;    // за сколько минут
const MIN_PASS_LEN = 6;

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

module.exports = { hashPassword, verifyPassword, verifySession, authSetup, authLogin, authLogout, authStatus, authMe, publicUser, publicCompany };
