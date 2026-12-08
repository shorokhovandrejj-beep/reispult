'use strict';
/* ============================== SaaS ЭТАП 3: API РОЛЕЙ И ПРАВ ==============================
   rolesList  — список ролей компании (стандартные + свои) с правами и числом сотрудников.
   saveRole   — создать свою роль или изменить права существующей (стандартной — переопределение).
   deleteRole — сбросить стандартную роль к матрице по умолчанию / удалить свою роль.
   Право roles_manage требуется всем методам (сторож в server.js); owner-role неизменяема. */

const { db } = require('../../db');
const { AppError } = require('../apperror');
const { str, newId } = require('../util');
const { nowStr } = require('../dates');
const { cidOf } = require('../tenant');
const { PERMS, ROLE_LABELS, rolePerms, rolesFor } = require('../permissions');
const { log } = require('../journal');

/* Права из запроса: массив валидных ключей, без дублей. */
const permsIn = p => {
  const arr = Array.isArray(p.perms) ? p.perms : [];
  const out = [];
  arr.forEach(x => { const k = str(x); if (PERMS[k] && out.indexOf(k) < 0) out.push(k); });
  return out;
};

function rolesList(p) {
  return { roles: rolesFor(cidOf(p)), perms: PERMS };
}

function saveRole(p) {
  const cid = cidOf(p);
  const perms = permsIn(p);
  const key = str(p.key);

  /* Новая своя роль */
  if (!key) {
    const name = str(p.name);
    if (!name) throw new AppError('Укажите название роли.');
    if (name.length > 60) throw new AppError('Название роли — не длиннее 60 символов.');
    const same = rolesFor(cid).filter(r => r.name.toLowerCase() === name.toLowerCase())[0];
    if (same) throw new AppError('Роль с таким названием уже есть.');
    if (!perms.length) throw new AppError('Отметьте хотя бы одно право — иначе сотрудник не сможет даже открыть рейсы.');
    const rk = 'r_' + newId().slice(0, 12);
    db.prepare('INSERT INTO role_permissions (company_id, role, name, perms, custom, created_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run(cid, rk, name, JSON.stringify(perms), nowStr());
    log('Роль', rk, '', 'создание', [{ field: 'Роль', old: '', nw: name + ' (' + perms.length + ' прав)' }]);
    return { key: rk, name: name };
  }

  /* Существующая роль */
  if (key === 'owner') throw new AppError('Роль «Владелец компании» всегда с полными правами и не изменяется.');
  const row = db.prepare('SELECT * FROM role_permissions WHERE company_id = ? AND role = ?').get(cid, key);
  const isCustom = !!(row && row.custom);
  if (!row && !ROLE_LABELS[key]) throw new AppError('Роль не найдена.');
  let name = isCustom ? (str(p.name) || row.name) : ROLE_LABELS[key];
  if (isCustom && str(p.name)) {
    if (str(p.name).length > 60) throw new AppError('Название роли — не длиннее 60 символов.');
    const same = rolesFor(cid).filter(r => r.key !== key && r.name.toLowerCase() === str(p.name).toLowerCase())[0];
    if (same) throw new AppError('Роль с таким названием уже есть.');
    name = str(p.name);
  }
  if (!perms.length) throw new AppError('Отметьте хотя бы одно право — иначе сотрудник не сможет даже открыть рейсы.');

  const old = row ? rolePerms(cid, key) : [];
  const added = perms.filter(x => old.indexOf(x) < 0).map(x => PERMS[x].label);
  const removed = old.filter(x => perms.indexOf(x) < 0).map(x => PERMS[x].label);
  const ren = isCustom && name !== row.name ? [{ field: 'Название', old: row.name, nw: name }] : [];
  if (isCustom) {
    db.prepare('UPDATE role_permissions SET name = ?, perms = ? WHERE company_id = ? AND role = ?')
      .run(name, JSON.stringify(perms), cid, key);
  } else {
    db.prepare('INSERT INTO role_permissions (company_id, role, name, perms, custom, created_at) VALUES (?, ?, ?, ?, 0, ?) '
      + 'ON CONFLICT(company_id, role) DO UPDATE SET perms = excluded.perms')
      .run(cid, key, ROLE_LABELS[key] || '', JSON.stringify(perms), nowStr());
  }
  const ch = ren.concat(
    added.map(x => ({ field: 'Право добавлено', old: '', nw: x })),
    removed.map(x => ({ field: 'Право снято', old: x, nw: '' })));
  if (ch.length) log('Роль', key, '', 'изменение прав', ch);
  return { key: key, name: name };
}

function deleteRole(p) {
  const cid = cidOf(p);
  const key = str(p.key);
  if (!key) throw new AppError('Укажите роль.');
  if (key === 'owner') throw new AppError('Роль «Владелец компании» нельзя удалить.');
  const row = db.prepare('SELECT * FROM role_permissions WHERE company_id = ? AND role = ?').get(cid, key);
  /* Стандартная роль без переопределения уже имеет права по умолчанию — считаем сброс успешным */
  if (!row) { if (ROLE_LABELS[key]) return { reset: true }; throw new AppError('Роль не найдена.'); }
  const users = db.prepare('SELECT COUNT(*) AS n FROM users WHERE company_id = ? AND role = ?').get(cid, key).n;
  if (row.custom) {
    if (users > 0) throw new AppError('Роль используется сотрудниками (' + users + '). Сначала назначьте им другую роль.');
    db.prepare('DELETE FROM role_permissions WHERE company_id = ? AND role = ?').run(cid, key);
    log('Роль', key, '', 'удаление', [{ field: 'Роль', old: row.name, nw: '' }]);
    return { reset: false };
  }
  /* Стандартная роль — сброс переопределения к матрице по умолчанию */
  db.prepare('DELETE FROM role_permissions WHERE company_id = ? AND role = ?').run(cid, key);
  log('Роль', key, '', 'сброс к стандартным правам', []);
  return { reset: true };
}

module.exports = { rolesList, saveRole, deleteRole };
