'use strict';
/* ============================== SaaS ЭТАП 6: СОТРУДНИКИ И ПРИГЛАШЕНИЯ ==============================
   staffList          — список сотрудников + активных приглашений (+ роли компании для формы приглашения).
   staffInvite        — пригласить сотрудника: создаётся ссылка-приглашение (вариант А, без почты,
                        ссылку владелец передаёт вручную), действует 7 дней. Пользователь создаётся
                        только когда приглашённый сам примет приглашение и задаст пароль.
   staffInviteInfo    — публично: что за приглашение (компания, роль, ФИО) — для экрана принятия.
   staffAcceptInvite  — публично: принять приглашение (пароль), авто-вход.
   staffDeclineInvite — публично: отклонить приглашение.
   staffCancelInvite  — отменить активное приглашение.
   staffResendInvite  — «перевыпустить» ссылку: новый токен, срок снова 7 дней.
   staffUpdate        — изменить ФИО и роль сотрудника (владельца менять нельзя).
   staffBlock/Unblock — блокировка (все сеансы закрываются) и восстановление доступа.
   staffDelete        — удалить сотрудника (история его действий в журнале сохраняется).
   Все методы управления требуют право staff_manage (сторож в server.js). */

const crypto = require('crypto');
const { db } = require('../../db');
const { str, newId, EMAIL_RE } = require('../util');
const { nowStr } = require('../dates');
const { AppError } = require('../apperror');
const { cidOf } = require('../tenant');
const { ROLE_LABELS, roleExists, rolesFor } = require('../permissions');
const { log } = require('../journal');
const auth = require('./auth');

const MIN_PASS_LEN = 6;
const INVITE_DAYS = 7;            // срок жизни ссылки-приглашения

const pad2 = n => (n < 10 ? '0' : '') + n;
const tsOf = d => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
  + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
const inviteExpiry = () => tsOf(new Date(Date.now() + INVITE_DAYS * 24 * 3600 * 1000));

/* Уборка: просроченные приглашения больше не показываются и не принимаются. */
function cleanupInvites() {
  db.prepare("DELETE FROM staff_invites WHERE state = 'active' AND expires_at <= ?").run(nowStr());
}

/* Человекочитаемое имя роли компании (стандартная или своя). */
function roleLabel(cid, role) {
  const r = rolesFor(cid).filter(x => x.key === role)[0];
  return r ? r.name : (ROLE_LABELS[role] || role);
}

function userOf(cid, id) {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(str(id));
  if (!u || u.company_id !== cid) throw new AppError('Сотрудник не найден.');
  return u;
}

/* ============================== Список ============================== */
function staffList(p) {
  const cid = cidOf(p);
  cleanupInvites();
  const roles = rolesFor(cid).filter(r => r.key !== 'owner');
  const users = db.prepare('SELECT id, email, fio, role, state, created_at FROM users WHERE company_id = ? ORDER BY created_at, email')
    .all(cid)
    .map(u => ({ id: u.id, email: u.email, fio: u.fio, role: u.role, role_label: roleLabel(cid, u.role),
      state: u.state, created_at: u.created_at, is_self: u.id === p._userId }));
  const invites = db.prepare("SELECT token, email, fio, role, created_at, expires_at FROM staff_invites WHERE company_id = ? AND state = 'active' ORDER BY created_at DESC")
    .all(cid)
    .map(i => ({ token: i.token, email: i.email, fio: i.fio, role: i.role, role_label: roleLabel(cid, i.role),
      created_at: i.created_at, expires_at: i.expires_at }));
  return { users: users, invites: invites, roles: roles };
}

/* ============================== Приглашение ============================== */
function staffInvite(p) {
  const cid = cidOf(p);
  cleanupInvites();
  const email = str(p.email).toLowerCase().trim();
  const fio = str(p.fio).trim();
  const role = str(p.role);
  if (!email || !EMAIL_RE.test(email)) throw new AppError('Укажите корректный email сотрудника.');
  if (!fio) throw new AppError('Укажите ФИО сотрудника.');
  if (fio.length > 80) throw new AppError('ФИО — не длиннее 80 символов.');
  if (!role) throw new AppError('Выберите роль для сотрудника.');
  if (role === 'owner') throw new AppError('Нельзя пригласить второго владельца — роль «Владелец компании» одна.');
  if (!roleExists(cid, role)) throw new AppError('Такой роли в компании нет. Создайте её в разделе «Роли и права».');
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) throw new AppError('Пользователь с таким email уже зарегистрирован в системе.');
  const dup = db.prepare("SELECT token FROM staff_invites WHERE company_id = ? AND email = ? AND state = 'active'").get(cid, email);
  if (dup) throw new AppError('Активное приглашение для этого email уже есть — отмените его или обновите ссылку.');
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO staff_invites (token, company_id, email, fio, role, created_at, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(token, cid, email, fio, role, nowStr(), inviteExpiry(), 'active');
  log('Сотрудник', '', '', 'приглашение', [{ field: 'Email', old: '', nw: email }, { field: 'ФИО', old: '', nw: fio }, { field: 'Роль', old: '', nw: roleLabel(cid, role) }]);
  return { rtoken: token, email: email }; /* rtoken, НЕ token — имя «token» шлюз резервирует для сессии */
}

/* Публично: что за приглашение (для экрана принятия). */
function staffInviteInfo(p) {
  cleanupInvites();
  const i = db.prepare("SELECT * FROM staff_invites WHERE token = ? AND state = 'active'").get(str(p.rtoken));
  if (!i || i.expires_at <= nowStr()) throw new AppError('Приглашение недействительно или устарело. Попросите отправить новую ссылку.');
  const c = db.prepare('SELECT name FROM companies WHERE id = ?').get(i.company_id);
  return { company_name: c ? c.name : '', email: i.email, fio: i.fio, role: i.role, role_label: roleLabel(i.company_id, i.role), expires_at: i.expires_at };
}

/* Публично: принять приглашение — создаётся пользователь и сразу выполняется вход. */
function staffAcceptInvite(p) {
  cleanupInvites();
  const pass = String(p.password || '');
  const pass2 = String(p.password2 || '');
  if (pass.length < MIN_PASS_LEN) throw new AppError('Пароль должен быть не короче ' + MIN_PASS_LEN + ' символов.');
  if (pass !== pass2) throw new AppError('Пароли не совпадают.');
  const i = db.prepare("SELECT * FROM staff_invites WHERE token = ? AND state = 'active'").get(str(p.rtoken));
  if (!i || i.expires_at <= nowStr()) throw new AppError('Приглашение недействительно или устарело. Попросите отправить новую ссылку.');
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(i.email)) throw new AppError('Пользователь с таким email уже зарегистрирован.');
  const uid = newId();
  db.prepare('INSERT INTO users (id, company_id, email, pass_hash, fio, role, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(uid, i.company_id, i.email, auth.hashPassword(pass), i.fio, i.role, 'active', nowStr());
  db.prepare("UPDATE staff_invites SET state = 'accepted' WHERE token = ?").run(i.token);
  /* Журнал: публичный метод — контекст компании приглашения ставим на время записи (журнал синхронный) */
  const journal = require('../journal');
  journal.setContext(i.company_id, i.fio + ' (' + i.email + ')');
  log('Сотрудник', uid, '', 'принял приглашение', [{ field: 'Email', old: '', nw: i.email }, { field: 'Роль', old: '', nw: roleLabel(i.company_id, i.role) }]);
  journal.setContext(null, null);
  return auth.finishLogin(uid, 'invite');
}

/* Публично: отклонить приглашение. */
function staffDeclineInvite(p) {
  cleanupInvites();
  const i = db.prepare("SELECT * FROM staff_invites WHERE token = ? AND state = 'active'").get(str(p.rtoken));
  if (!i) throw new AppError('Приглашение не найдено или уже обработано.');
  db.prepare("UPDATE staff_invites SET state = 'declined' WHERE token = ?").run(i.token);
  return { ok: true };
}

/* Отменить активное приглашение. */
function staffCancelInvite(p) {
  const cid = cidOf(p);
  const i = db.prepare('SELECT * FROM staff_invites WHERE token = ?').get(str(p.rtoken));
  if (!i || i.company_id !== cid) throw new AppError('Приглашение не найдено.');
  if (i.state !== 'active') throw new AppError('Приглашение уже обработано.');
  db.prepare("UPDATE staff_invites SET state = 'canceled' WHERE token = ?").run(i.token);
  log('Сотрудник', '', '', 'приглашение отменено', [{ field: 'Email', old: i.email, nw: '' }]);
  return { ok: true };
}

/* Обновить ссылку: новый токен, срок снова 7 дней. */
function staffResendInvite(p) {
  const cid = cidOf(p);
  const i = db.prepare('SELECT * FROM staff_invites WHERE token = ?').get(str(p.rtoken));
  if (!i || i.company_id !== cid) throw new AppError('Приглашение не найдено.');
  if (i.state !== 'active') throw new AppError('Приглашение уже обработано — отправьте новое.');
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('UPDATE staff_invites SET token = ?, expires_at = ? WHERE token = ?').run(token, inviteExpiry(), i.token);
  log('Сотрудник', '', '', 'приглашение обновлено', [{ field: 'Email', old: '', nw: i.email }]);
  return { rtoken: token };
}

/* Изменить ФИО и роль сотрудника. */
function staffUpdate(p) {
  const cid = cidOf(p);
  const u = userOf(cid, p.id);
  if (u.role === 'owner') throw new AppError('Роль и данные владельца компании изменить нельзя.');
  const fio = str(p.fio).trim();
  const role = str(p.role);
  if (!fio) throw new AppError('Укажите ФИО сотрудника.');
  if (fio.length > 80) throw new AppError('ФИО — не длиннее 80 символов.');
  if (!role) throw new AppError('Выберите роль.');
  if (role === 'owner') throw new AppError('Нельзя назначить роль «Владелец компании» — она одна.');
  if (!roleExists(cid, role)) throw new AppError('Такой роли в компании нет.');
  const ch = [];
  if (u.fio !== fio) ch.push({ field: 'ФИО', old: u.fio, nw: fio });
  if (u.role !== role) ch.push({ field: 'Роль', old: roleLabel(cid, u.role), nw: roleLabel(cid, role) });
  db.prepare('UPDATE users SET fio = ?, role = ? WHERE id = ?').run(fio, role, u.id);
  if (ch.length) log('Сотрудник', u.id, '', 'изменение', ch);
  return { ok: true };
}

/* Блокировка: пользователь не может войти, все его сеансы закрываются. */
function staffBlock(p) {
  const cid = cidOf(p);
  const u = userOf(cid, p.id);
  if (u.role === 'owner') throw new AppError('Владельца компании нельзя заблокировать.');
  if (u.id === p._userId) throw new AppError('Нельзя заблокировать самого себя.');
  if (u.state === 'blocked') return { ok: true };
  db.prepare("UPDATE users SET state = 'blocked' WHERE id = ?").run(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  log('Сотрудник', u.id, '', 'блокировка', [{ field: 'Доступ', old: 'активен', nw: 'заблокирован' }]);
  return { ok: true };
}

function staffUnblock(p) {
  const cid = cidOf(p);
  const u = userOf(cid, p.id);
  if (u.state !== 'blocked') return { ok: true };
  db.prepare("UPDATE users SET state = 'active' WHERE id = ?").run(u.id);
  log('Сотрудник', u.id, '', 'восстановление доступа', [{ field: 'Доступ', old: 'заблокирован', nw: 'активен' }]);
  return { ok: true };
}

/* Удаление сотрудника: сама запись удаляется, а его действия в журнале остаются (автор хранится текстом). */
function staffDelete(p) {
  const cid = cidOf(p);
  const u = userOf(cid, p.id);
  if (u.role === 'owner') throw new AppError('Владельца компании нельзя удалить.');
  if (u.id === p._userId) throw new AppError('Нельзя удалить самого себя.');
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  log('Сотрудник', u.id, '', 'удаление', [{ field: 'Email', old: u.email, nw: '' }, { field: 'ФИО', old: u.fio, nw: '' }]);
  return { ok: true };
}

module.exports = { staffList, staffInvite, staffInviteInfo, staffAcceptInvite, staffDeclineInvite, staffCancelInvite, staffResendInvite, staffUpdate, staffBlock, staffUnblock, staffDelete };
