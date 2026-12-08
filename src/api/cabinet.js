'use strict';
/* ============================== SaaS ЭТАП 5: ЛИЧНЫЙ КАБИНЕТ ==============================
   - companyInfo: данные компании + информация об аккаунте (кто вошёл, роль, сотрудников).
   - saveCompany: редактирование карточки компании (право settings_manage; владелец всегда).
   - changePassword: смена своего пароля (нужен текущий пароль); другие сеансы закрываются. */

const { db } = require('../../db');
const { AppError } = require('../apperror');
const { str, EMAIL_RE } = require('../util');
const { log, diffObj } = require('../journal');
const { cidOf } = require('../tenant');
const { innValid, hashPassword, verifyPassword } = require('./auth');

const MIN_PASS_LEN = 6;
const ROLE_LABELS = { owner: 'Владелец компании', admin: 'Администратор', logist: 'Логист', manager: 'Менеджер', viewer: 'Наблюдатель' };

/* Информация для экрана «Личный кабинет». */
function companyInfo(p) {
  const cid = cidOf(p);
  const c = db.prepare('SELECT * FROM companies WHERE id = ?').get(cid);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(p._userId);
  const staff = db.prepare('SELECT COUNT(*) AS n FROM users WHERE company_id = ?').get(cid).n;
  return {
    company: c ? { name: c.name, inn: c.inn, phone: c.phone, email: c.email, address: c.address, created_at: c.created_at } : null,
    account: u ? { email: u.email, fio: u.fio, role: u.role, role_label: ROLE_LABELS[u.role] || u.role, created_at: u.created_at } : null,
    staff: staff
  };
}

/* Редактирование карточки компании. Изменения пишутся в журнал. */
function saveCompany(p) {
  const cid = cidOf(p);
  const c = db.prepare('SELECT * FROM companies WHERE id = ?').get(cid);
  if (!c) throw new AppError('Компания не найдена.');
  const name = str(p.name).trim();
  const inn = String(p.inn || '').replace(/\D/g, '');
  const phone = str(p.phone).trim().slice(0, 40);
  const email = str(p.email).toLowerCase().trim();
  const address = str(p.address).trim().slice(0, 300);
  if (!name || name.length < 2) throw new AppError('Укажите название компании (минимум 2 символа).');
  if (inn && !innValid(inn)) throw new AppError('ИНН указан неверно: нужно 10 или 12 цифр, контрольная цифра не сходится.');
  if (email && !EMAIL_RE.test(email)) throw new AppError('Некорректный email компании.');
  if (inn && inn !== c.inn && db.prepare('SELECT id FROM companies WHERE inn = ?').get(inn)) throw new AppError('Компания с таким ИНН уже зарегистрирована.');
  const next = { name: name, inn: inn, phone: phone, email: email, address: address };
  const prev = { name: c.name, inn: c.inn, phone: c.phone, email: c.email, address: c.address };
  const changes = diffObj(prev, next, { name: 'Название', inn: 'ИНН', phone: 'Телефон', email: 'Email', address: 'Адрес' });
  db.prepare('UPDATE companies SET name = ?, inn = ?, phone = ?, email = ?, address = ? WHERE id = ?')
    .run(next.name, next.inn, next.phone, next.email, next.address, cid);
  if (changes.length) log('Компания', cid, '', 'изменение', changes);
  return { company: { name: name, inn: inn, phone: phone, email: email, address: address, created_at: c.created_at } };
}

/* Смена собственного пароля. Текущий пароль обязателен. */
function changePassword(p) {
  const uid = p._userId;
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  if (!u) throw new AppError('Пользователь не найден.');
  if (!verifyPassword(String(p.current || ''), u.pass_hash)) throw new AppError('Текущий пароль указан неверно.');
  const pass = String(p.password || '');
  if (pass.length < MIN_PASS_LEN) throw new AppError('Новый пароль должен быть не короче ' + MIN_PASS_LEN + ' символов.');
  if (pass !== String(p.password2 || '')) throw new AppError('Новые пароли не совпадают.');
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(pass), uid);
  /* закрываем все сеансы, кроме текущего (на других устройствах придётся войти заново) */
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(uid, str(p._token));
  log('Профиль', uid, '', 'Смена пароля', []);
  return { ok: true };
}

module.exports = { companyInfo, saveCompany, changePassword };
