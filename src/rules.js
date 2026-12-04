'use strict';
/* ============================== Правила статусов (перенос из Code.gs) ============================== */

const { STATUSES, FLOW, BACK, LABELS, BASE_REQ } = require('./constants');
const { AppError } = require('./apperror');

/* Допустимые целевые статусы для ручного перехода. «Оплачен» — только автоматически. */
function allowedTargets(from) {
  if (from === 'Черновик') return FLOW.slice();
  if (from === 'Оплачен') return ['Завершён'];
  const idx = FLOW.indexOf(from);
  const out = FLOW.filter((s, i) => i > idx);
  (BACK[from] || []).forEach(s => { if (out.indexOf(s) < 0) out.push(s); });
  return STATUSES.filter(s => out.indexOf(s) >= 0);
}

/* Обязательные поля для перехода from → to (п. 4.1–4.2 ТЗ). */
function requiredKeys(from, to, category) {
  const k = [];
  if (from === 'Черновик') {
    k.push('category');
    if (category === 'Экспедиция') k.push('logist_id');
    if (to !== 'Оформлен') k.push('carrier', 'driver', 'truck', 'trailer');
  }
  if (from === 'Оформлен') {
    k.push('assignment_no', 'assignment_date', 'etrn_no', 'etrn_date');
    if (to === 'Завершён') k.push('carrier', 'driver', 'truck', 'trailer');
  }
  if (to === 'Отправлен клиенту' || to === 'Ожидание оплаты') k.push('docs_delivered_date', 'invoice_no');
  const u = k.filter((x, i) => k.indexOf(x) === i);
  return category === 'Собственный' ? u.filter(x => x !== 'carrier') : u;
}

/* Обязательные поля при простом сохранении карточки в текущем статусе. */
function requiredForStatus(t) {
  const k = BASE_REQ.slice();
  if (t.status !== 'Черновик') {
    k.push('category');
    if (t.category === 'Экспедиция') k.push('logist_id');
  }
  if (t.status === 'Отправлен клиенту' || t.status === 'Ожидание оплаты') k.push('docs_delivered_date', 'invoice_no');
  return k;
}

function missing(obj, keys) {
  return keys.filter(k => {
    const v = obj[k];
    return k === 'tariff' ? !(Number(v) > 0) : (v === '' || v === null || v === undefined);
  }).map(k => ({ key: k, label: LABELS[k] }));
}

/* Проверка версии рейса (аналог checkRev_): защищает от одновременной правки. */
function checkRev(t, p) {
  if (p.force || p.rev === undefined || p.rev === null) return;
  if (Number(p.rev) !== (Number(t.rev) || 0))
    throw new AppError('Рейс №' + t.number + ' был изменён (' + String(t.updated_at).slice(0, 16).replace('T', ' ') + '), пока вы его редактировали.', null, 'conflict');
}

module.exports = { allowedTargets, requiredKeys, requiredForStatus, missing, checkRev };
