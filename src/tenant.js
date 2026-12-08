'use strict';
/* ============================== Multi-tenant: помощники изоляции данных (Этап 2 SaaS) ==============================
   Все проверки принадлежности записи текущей компании собраны здесь.
   cid всегда берётся из сессии (server.js кладёт p._companyId) и НИКОГДА — из тела запроса клиента. */

const { AppError } = require('./apperror');

/* Достаём company_id из инжектированного payload. Если сессии нет — требуем вход. */
function cidOf(p) {
  if (!p || !p._companyId) throw new AppError('Требуется вход.', null, 'auth');
  return p._companyId;
}

/* Найти запись таблицы по id внутри компании или null (без броска). */
function findOwned(table, id, cid) {
  if (!id) return null;
  const { db } = require('../db'); // require внутри, чтобы избежать циклической инициализации на старте
  return db.prepare('SELECT * FROM ' + table + ' WHERE id = ? AND company_id = ?').get(id, cid) || null;
}

/* Найти запись ИЛИ бросить «не найден»: чужая (из другой компании) и несуществующая
   записи для клиента неотличимы — так утечки содержимого чужих данных нет. */
function getOwned(table, id, cid, msg) {
  const row = findOwned(table, id, cid);
  if (!row) throw new AppError(msg || 'Запись не найдена.', null, 'notfound');
  return row;
}

module.exports = { cidOf, findOwned, getOwned };
