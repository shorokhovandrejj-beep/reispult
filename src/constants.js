'use strict';
/* ============================== КОНСТАНТЫ (перенос из Code.gs) ============================== */

const APP_TZ = process.env.APP_TZ || 'Europe/Moscow';

const CATEGORIES = ['Экспедиция', 'Собственный'];

const STATUSES = ['Черновик', 'Оформлен', 'В пути', 'Завершён', 'Ожидание документов',
  'Документы получены', 'Отправлен клиенту', 'Ожидание оплаты', 'Оплачен'];

// Порядок основного процесса (без «Черновик» и «Оплачен»).
const FLOW = ['Оформлен', 'В пути', 'Завершён', 'Ожидание документов',
  'Документы получены', 'Отправлен клиенту', 'Ожидание оплаты'];

// Разрешённые ВОЗВРАТЫ (п. 4.2 ТЗ).
const BACK = {
  'Ожидание документов': ['В пути'],
  'Документы получены': ['Ожидание документов'],
  'Отправлен клиенту': ['Документы получены'],
  'Ожидание оплаты': ['Отправлен клиенту', 'Документы получены', 'Ожидание документов'],
  'Завершён': ['В пути', 'Ожидание документов', 'Документы получены', 'Отправлен клиенту', 'Ожидание оплаты'],
  'Оплачен': ['Завершён']
};

const LABELS = {
  client_id: 'Клиент', category: 'Категория', logist_id: 'Логист',
  from_city: 'Город отправления', via_points: 'Промежуточные точки', to_city: 'Город назначения',
  load_date: 'Дата погрузки', load_time: 'Время погрузки', unload_date: 'Плановая дата выгрузки', unload_time: 'Время выгрузки', tariff: 'Тариф',
  cargo_no: 'Номер Карго', order_no: 'Номер заказа / груза', carrier: 'Перевозчик', driver: 'Водитель', truck: 'Тягач', trailer: 'Прицеп',
  assignment_no: 'Номер поручения', assignment_date: 'Дата поручения',
  etrn_no: 'Номер ЭТрН', etrn_date: 'Дата создания ЭТрН',
  docs_received_date: 'Дата получения документов от перевозчика',
  docs_delivered_date: 'Дата доставки документов клиенту',
  invoice_no: 'Номер счёта', note: 'Примечание'
};

const EDITABLE = Object.keys(LABELS);
const DATE_FIELDS = ['load_date', 'unload_date', 'assignment_date', 'etrn_date', 'docs_received_date', 'docs_delivered_date'];
const BASE_REQ = ['client_id', 'from_city', 'to_city', 'load_date', 'unload_date', 'tariff'];

module.exports = { APP_TZ, CATEGORIES, STATUSES, FLOW, BACK, LABELS, EDITABLE, DATE_FIELDS, BASE_REQ };
