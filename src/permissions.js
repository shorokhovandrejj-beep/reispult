'use strict';
/* ============================== SaaS ЭТАП 3 «РОЛИ И ПРАВА ДОСТУПА» ==============================
   Единый каталог прав (PERMS) + стандартные роли (DEFAULT_ROLES) + проверка прав (сторож).
   Права проверяются ТОЛЬКО на сервере: frontend лишь скрывает недоступные кнопки.
   Компания хранит переопределения прав в таблице role_permissions (company_id, role).
   Роль «owner» (Владелец компании) — всегда ВСЕ права, не настраивается и не удаляется. */

const { db } = require('../db');
const { safeJson } = require('./dates');

/* Каталог прав: ключ -> { label — человекочитаемое название, group — группа для экрана настроек }. */
const PERMS = {
  trips_view:      { label: 'Просмотр рейсов', group: 'Рейсы' },
  trips_create:    { label: 'Создание рейсов', group: 'Рейсы' },
  trips_edit:      { label: 'Редактирование рейсов и статусов', group: 'Рейсы' },
  trips_delete:    { label: 'Удаление рейсов, корзина', group: 'Рейсы' },
  tasks_manage:    { label: 'Работа с задачами', group: 'Рейсы' },
  clients_manage:  { label: 'Работа с клиентами', group: 'Справочники' },
  dirs_manage:     { label: 'Справочники: логисты, водители, перевозчики, транспорт, фильтры', group: 'Справочники' },
  finance_view:    { label: 'Просмотр финансов, дашборда и аналитики', group: 'Финансы' },
  payments_add:    { label: 'Добавление платежей', group: 'Финансы' },
  payments_edit:   { label: 'Изменение и удаление платежей', group: 'Финансы' },
  journal_view:    { label: 'Просмотр журнала изменений', group: 'Отчёты' },
  settings_manage: { label: 'Настройки компании и планы на месяц', group: 'Администрирование' },
  staff_manage:    { label: 'Управление сотрудниками', group: 'Администрирование' },
  roles_manage:    { label: 'Управление ролями и правами', group: 'Администрирование' }
};

/* Стандартные роли (ключ -> набор прав по умолчанию). owner — все права. */
const DEFAULT_ROLES = {
  owner: null, /* все права, матрица не применяется */
  admin: Object.keys(PERMS).filter(p => p !== 'roles_manage'),
  logist: ['trips_view', 'trips_create', 'trips_edit', 'tasks_manage', 'dirs_manage'],
  manager: ['trips_view', 'trips_create', 'trips_edit', 'clients_manage'],
  viewer: ['trips_view']
};

/* Человекочитаемые названия стандартных ролей (показываются в настройках и при приглашении сотрудников). */
const ROLE_LABELS = {
  owner: 'Владелец компании',
  admin: 'Администратор',
  logist: 'Логист',
  manager: 'Менеджер',
  viewer: 'Наблюдатель'
};

const allPermKeys = () => Object.keys(PERMS);

/* Эффективные права роли компании: переопределение из role_permissions либо стандартная матрица. */
function rolePerms(cid, role) {
  if (role === 'owner') return allPermKeys();
  const r = String(role || '');
  const row = db.prepare('SELECT perms FROM role_permissions WHERE company_id = ? AND role = ?').get(String(cid || ''), r);
  if (row) return safeJson(row.perms, []).filter(p => !!PERMS[p]);
  return (DEFAULT_ROLES[r] || []).slice();
}

/* Проверка одного права для пользователя сессии. */
function hasPerm(user, perm) {
  if (!user) return false;
  if (user.role === 'owner') return true;
  return rolePerms(user.company_id, user.role).indexOf(perm) >= 0;
}

/* Сторож поддерживает и список прав: доступ, если есть ХОТЯ БЫ ОДНО из них. */
function hasPermAny(user, need) {
  const list = Array.isArray(need) ? need : [need];
  return list.some(x => hasPerm(user, x));
}

/* Существует ли роль у компании: стандартная либо своя (custom=1 в role_permissions). */
function roleExists(cid, role) {
  const r = String(role || '');
  if (r === 'owner' || DEFAULT_ROLES[r]) return true;
  return !!db.prepare('SELECT 1 FROM role_permissions WHERE company_id = ? AND role = ? AND custom = 1').get(String(cid || ''), r);
}

/* Список ролей компании для экрана настроек: стандартные + свои, с числом пользователей. */
function rolesFor(cid) {
  const c = String(cid || '');
  const counts = {};
  db.prepare('SELECT role, COUNT(*) AS n FROM users WHERE company_id = ? GROUP BY role').all(c)
    .forEach(x => { counts[x.role] = x.n; });
  const out = Object.keys(DEFAULT_ROLES).map(key => ({
    key: key,
    name: ROLE_LABELS[key],
    custom: false,
    system: true,
    perms: rolePerms(c, key),
    users: counts[key] || 0
  }));
  db.prepare('SELECT role, name, perms FROM role_permissions WHERE company_id = ? AND custom = 1').all(c)
    .forEach(x => out.push({ key: x.role, name: x.name || x.role, custom: true, system: false,
      perms: safeJson(x.perms, []).filter(p => !!PERMS[p]), users: counts[x.role] || 0 }));
  return out;
}

module.exports = { PERMS, DEFAULT_ROLES, ROLE_LABELS, rolePerms, hasPerm, hasPermAny, roleExists, rolesFor };
