'use strict';
/* ============================== ЗАДАЧИ (перенос Code.gs: ЗАДАЧИ) ============================== */

const { db } = require('../../db');
const { AppError } = require('../apperror');
const { str, newId } = require('../util');
const { nowStr } = require('../dates');
const { log, diffObj } = require('../journal');
const { cidOf, getOwned } = require('../tenant');

const TASK_LABELS = { title: 'Задача', note: 'Описание', due_date: 'Срок', trip_id: 'Рейс (id)' };

/* Аналог saveTask_: создать или обновить задачу. */
function saveTask(p) {
  const cid = cidOf(p);
  const title = str(p.title), due = str(p.due_date), tripId = str(p.trip_id);
  if (!title) throw new AppError('Укажите название задачи.');
  if (title.length > 200) throw new AppError('Название задачи — не длиннее 200 символов.');
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new AppError('Неверный формат срока задачи.');
  if (tripId && !db.prepare("SELECT id FROM trips WHERE id = ? AND deleted_at = '' AND company_id = ?").get(tripId, cid)) throw new AppError('Рейс для привязки не найден.');
  const rec = { trip_id: tripId, title: title, note: str(p.note).slice(0, 1000), due_date: due };
  if (p.id) {
    const x = getOwned('tasks', p.id, cid, 'Задача не найдена.');
    const ch = diffObj(x, rec, TASK_LABELS);
    db.prepare('UPDATE tasks SET trip_id = ?, title = ?, note = ?, due_date = ? WHERE id = ?')
      .run(rec.trip_id, rec.title, rec.note, rec.due_date, x.id);
    if (ch.length) log('Задача', x.id, rec.trip_id, 'изменение', ch);
    return { id: x.id };
  }
  rec.id = newId(); rec.status = 'open'; rec.created_at = nowStr(); rec.done_at = '';
  db.prepare('INSERT INTO tasks (id, trip_id, title, note, due_date, status, created_at, done_at, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(rec.id, rec.trip_id, rec.title, rec.note, rec.due_date, rec.status, rec.created_at, rec.done_at, cid);
  log('Задача', rec.id, rec.trip_id, 'создание', [{ field: 'Задача', old: '', nw: rec.title }]);
  return { id: rec.id };
}

/* Аналог toggleTask_: отметить выполненной / вернуть в работу. */
function toggleTask(p) {
  const x = getOwned('tasks', p.id, cidOf(p), 'Задача не найдена.');
  const done = !!p.done;
  db.prepare('UPDATE tasks SET status = ?, done_at = ? WHERE id = ?').run(done ? 'done' : 'open', done ? nowStr() : '', x.id);
  log('Задача', x.id, x.trip_id, done ? 'выполнена' : 'возвращена в работу', []);
  return { id: x.id };
}

/* Аналог deleteTask_. */
function deleteTask(p) {
  const x = getOwned('tasks', p.id, cidOf(p), 'Задача не найдена.');
  db.prepare('DELETE FROM tasks WHERE id = ?').run(x.id);
  log('Задача', x.id, x.trip_id, 'удаление', [{ field: 'Задача', old: x.title }]);
  return { id: p.id };
}

module.exports = { saveTask, toggleTask, deleteTask };
