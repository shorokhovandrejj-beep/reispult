'use strict';
/* ============================== ИМПОРТ ИЗ EXCEL (SaaS) ==============================
   Этап 2а: КЛИЕНТЫ (Справочник → вкладка «Клиенты»), Этап 2б: ЛОГИСТЫ (Справочник → вкладка «Логисты»).
   Этап 2в: РЕЙСЫ (Диспетчерская).

   Как это работает:
   1) importTemplate  — система сама генерирует .xlsx-шаблон (exceljs): лист «Данные»
      с русскими заголовками и выпадающими списками + лист «Инструкция».
   2) importCheck     — файл (base64 через общий шлюз /api) разбирается и КАЖДАЯ строка
      проверяется ДО записи в базу. Ничего не пишется — только отчёт:
      {всего строк, корректных, с ошибками, дубликатов, таблица проблем}.
   3) importCommit    — файл проверяется ЗАНОВО (клиент присылает его повторно, поэтому
      серверу не нужно ничего хранить между шагами) и в ОДНОЙ транзакции записываются
      только корректные строки. Строка с ошибкой в базу не попадает НИКОГДА.
   4) importHistory   — история импортов компании (таблица import_logs).

   Безопасность SaaS:
   - право на все методы — clients_manage (проверяет сторож METHOD_PERM в server.js);
   - company_id берётся ТОЛЬКО из сессии (cidOf) — company_id из файла игнорируется;
   - все запросы к базе — подготовленные выражения (SQL-инъекции невозможны);
   - принимаются только настоящие .xlsx (zip-архив, подпись PK), до 5 МБ. */

const ExcelJS = require('exceljs');
const { db, tx } = require('../../db');
const { AppError } = require('../apperror');
const { newId, EMAIL_RE, round2 } = require('../util');
const { nowStr } = require('../dates');
const { log, actor, addHistory } = require('../journal');
const { nextNumber } = require('./trips');
const { normCity } = require('./cities');
const { CATEGORIES } = require('../constants');
const { cidOf } = require('../tenant');

const MAX_BYTES = 5 * 1024 * 1024; /* предел размера файла: 5 МБ */
const MAX_ROWS = 5000;             /* предел строк в файле */

/* --- спецификация шаблона клиентов: единый источник заголовков и правил --- */
const SHEET_DATA = 'Данные';
const SHEET_HELP = 'Инструкция';
const CLIENT_COLS = [
  { key: 'name',  title: 'Название *',             width: 34 },
  { key: 'inn',   title: 'ИНН',                    width: 16 },
  { key: 'em1',   title: 'Email *',                width: 28 },
  { key: 'em2',   title: 'Email 2',                width: 28 },
  { key: 'em3',   title: 'Email 3',                width: 28 },
  { key: 'days',  title: 'Отсрочка оплаты, дней *', width: 22 },
  { key: 'dtype', title: 'Тип дней отсрочки',       width: 20 },
  { key: 'state', title: 'Статус',                  width: 14 }
];
const DTYPE_LIST = ['Календарных', 'Рабочих'];
const STATE_LIST = ['Активный', 'Неактивный', 'Архив'];
const DTYPE_MAP = { '': 'calendar', 'Календарных': 'calendar', 'Рабочих': 'working' };
const STATE_MAP = { '': 'active', 'Активный': 'active', 'Неактивный': 'inactive', 'Архив': 'archived' };

/* --- спецификация шаблона логистов (Этап 2б) --- */
const LOGIST_COLS = [
  { key: 'name',  title: 'ФИО *',   width: 34 },
  { key: 'phone', title: 'Телефон', width: 22 },
  { key: 'email', title: 'Email',   width: 28 },
  { key: 'state', title: 'Статус',  width: 14 }
];
const LOGIST_STATE_LIST = ['Активный', 'Архив'];
const LOGIST_STATE_MAP = { '': 'active', 'Активный': 'active', 'Архив': 'archived' };

/* Ячейка Excel может быть не только текстом: MS Excel сам превращает введённый email
   в гиперссылку (внутри — объект {text, hyperlink}), часть текста бывает
   «форматированной» ({richText}), в формулах значение лежит в result. Достаём
   человекочитаемый текст из любого варианта. */
const cellText = v => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map(t => (t && t.text) || '').join('');
    if (v.text !== undefined && v.text !== null) return String(v.text);
    if (v.result !== undefined && v.result !== null) return cellText(v.result);
    return '';
  }
  return String(v);
};
const norm = v => cellText(v).trim();

/* ============================== 1. ШАБЛОН ============================== */
async function clientTemplate() {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'RUTEMO';

  const ws = wb.addWorksheet(SHEET_DATA, { views: [{ state: 'frozen', y: 1 }] });
  ws.columns = CLIENT_COLS.map(c => ({ key: c.key, width: c.width }));
  const head = ws.getRow(1);
  CLIENT_COLS.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.title;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F5496' } };
    cell.alignment = { vertical: 'middle', wrapText: true };
  });
  head.height = 22;
  /* выпадающие списки на 2000 строк вперёд (тип дней отсрочки, статус) */
  for (let r = 2; r <= 2001; r++) {
    ws.getCell(r, 7).dataValidation = { type: 'list', allowBlank: true, formulae: ['"' + DTYPE_LIST.join(',') + '"'], showErrorMessage: true, errorStyle: 'warning', error: 'Выберите значение из списка: ' + DTYPE_LIST.join(', ') + ' (или оставьте пустым)' };
    ws.getCell(r, 8).dataValidation = { type: 'list', allowBlank: true, formulae: ['"' + STATE_LIST.join(',') + '"'], showErrorMessage: true, errorStyle: 'warning', error: 'Выберите значение из списка: ' + STATE_LIST.join(', ') + ' (или оставьте пустым)' };
  }

  const wh = wb.addWorksheet(SHEET_HELP);
  wh.getColumn(1).width = 110;
  const lines = [
    'RUTEMO · Шаблон импорта клиентов',
    '',
    'Как заполнить:',
    '1. Перейдите на лист «Данные» и заполняйте по одной строке на каждого клиента (начиная со 2-й строки).',
    '2. Не переименовывайте листы и не меняйте заголовки в первой строке — по ним система находит столбцы. Лишние столбцы добавлять не нужно.',
    '3. Поля со звёздочкой (*) обязательны: Название, Email, Отсрочка оплаты, дней.',
    '4. «Отсрочка оплаты, дней» — целое число от 0 до 365.',
    '5. «Тип дней отсрочки» и «Статус» выбирайте из выпадающего списка; если оставить пустым — будут значения по умолчанию (Календарных / Активный).',
    '6. Сохраните файл в формате .xlsx (MS Excel: «Файл» → «Сохранить как» → «Книга Excel (.xlsx)»; LibreOffice сохраняет .xlsx по умолчанию).',
    '7. Вернитесь в RUTEMO: Справочник → Клиенты → «Импорт из Excel» → «Выбрать файл» → «Проверить файл».',
    '',
    'Пример заполнения одной строки:',
    'Название: ООО «Ромашка»',
    'ИНН: 7701234567',
    'Email: logist@romashka.ru (в колонках Email, Email 2, Email 3 можно указать до 3 адресов; хотя бы один — обязателен)',
    'Отсрочка оплаты, дней: 30',
    'Тип дней отсрочки: Календарных (или Рабочих)',
    'Статус: Активный (или Неактивный, Архив)',
    '',
    'Важно: в систему попадут только строки без ошибок. Перед записью система покажет список проблем по каждой строке, и вы решите, что делать: исправить файл или импортировать только корректные строки.'
  ];
  lines.forEach((t, i) => {
    const cell = wh.getCell(i + 1, 1);
    cell.value = t;
    cell.alignment = { wrapText: true, vertical: 'top' };
    if (i === 0) cell.font = { bold: true, size: 13 };
  });

  const buf = await wb.xlsx.writeBuffer();
  return { filename: 'RUTEMO-шаблон-клиентов.xlsx', data: Buffer.from(buf).toString('base64') };
}

/* ============================== 2. РАЗБОР ФАЙЛА ============================== */
async function parseXlsx(p, cols) {
  const b64 = typeof p.data === 'string' ? p.data : '';
  if (!b64) throw new AppError('Файл не выбран.');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new AppError('Файл пустой.');
  if (buf.length > MAX_BYTES) throw new AppError('Файл больше 5 МБ. Разбейте данные на несколько файлов.');
  /* .xlsx — это zip-архив; настоящие файлы начинаются с подписи «PK» */
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4B)
    throw new AppError('Это не файл Excel (.xlsx). Пересохраните таблицу в формате .xlsx и попробуйте снова.');
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf); }
  catch (e) { throw new AppError('Не удалось прочитать файл. Похоже, он повреждён или это не .xlsx. Скачайте шаблон заново и заполните его.'); }
  const ws = wb.getWorksheet(SHEET_DATA) || wb.worksheets[0];
  if (!ws) throw new AppError('В файле нет ни одного листа с данными.');

  /* заголовки должны совпадать с шаблоном — иначе честная ошибка, а не молчаливый сбой */
  const headRow = ws.getRow(1).values || [];
  const found = cols.map((c, i) => norm(headRow[i + 1]));
  const bad = [];
  cols.forEach((c, i) => { if (found[i] !== c.title) bad.push('ожидалось «' + c.title + '», в файле — «' + (found[i] || '—') + '»'); });
  if (bad.length)
    throw new AppError('Заголовки столбцов не совпадают с шаблоном. Не меняйте первую строку — лучше скачайте шаблон заново и перенесите данные в него. Несовпадения: ' + bad.join('; ') + '.');

  const rows = [];
  const last = Math.min(ws.rowCount, MAX_ROWS + 1);
  for (let r = 2; r <= last; r++) {
    const vals = ws.getRow(r).values || [];
    const rec = {};
    cols.forEach((c, i) => { rec[c.key] = vals[i + 1]; });
    if (cols.every(c => norm(rec[c.key]) === '')) continue; /* пустые строки пропускаем */
    rows.push({ row: r, vals: rec });
  }
  if (rows.length > MAX_ROWS) throw new AppError('В файле больше ' + MAX_ROWS + ' строк. Разбейте данные на несколько файлов.');
  return rows;
}
const parseClientsFile = p => parseXlsx(p, CLIENT_COLS);
const parseLogistsFile = p => parseXlsx(p, LOGIST_COLS);

/* ============================== 3. ПРОВЕРКА СТРОК (общая для check/commit) ============================== */
const errOf = (row, field, value, problem) => ({ row: row, field: field, value: value, problem: problem });

function validateClients(rows, cid) {
  /* названия клиентов этой компании — для проверки дубликатов со справочником */
  const existing = new Set(db.prepare('SELECT name FROM clients WHERE company_id = ?').all(cid).map(c => String(c.name).trim().toLowerCase()));
  const used = new Set(existing);
  const problems = []; /* [{row, field, value, problem}] */
  const valid = [];    /* корректные записи, готовые к INSERT */
  let dupCount = 0;

  rows.forEach(r => {
    const v = r.vals, row = r.row;
    const name = norm(v.name), inn = norm(v.inn);
    const emails = [norm(v.em1), norm(v.em2), norm(v.em3)].filter(Boolean);
    const daysRaw = norm(v.days);
    const dtypeRaw = norm(v.dtype), stateRaw = norm(v.state);
    const rowErrs = [];

    if (!name) rowErrs.push(errOf(row, 'Название', '', 'Обязательное поле: укажите название клиента.'));
    if (inn && !/^\d{10}(\d{2})?$/.test(inn)) rowErrs.push(errOf(row, 'ИНН', inn, 'ИНН должен состоять из 10 или 12 цифр.'));
    if (!emails.length) rowErrs.push(errOf(row, 'Email', '', 'Обязательное поле: укажите хотя бы один email.'));
    emails.forEach(e => { if (!EMAIL_RE.test(e)) rowErrs.push(errOf(row, 'Email', e, 'Некорректный email.')); });
    if (daysRaw === '') rowErrs.push(errOf(row, 'Отсрочка оплаты, дней', '', 'Обязательное поле: укажите отсрочку оплаты — целое число дней от 0 до 365.'));
    else {
      const n = Number(daysRaw.replace(/\s/g, '').replace(',', '.'));
      if (!Number.isInteger(n) || n < 0 || n > 365) rowErrs.push(errOf(row, 'Отсрочка оплаты, дней', daysRaw, 'Отсрочка — целое число дней от 0 до 365.'));
    }
    const dtype = DTYPE_MAP[dtypeRaw];
    if (dtype === undefined) rowErrs.push(errOf(row, 'Тип дней отсрочки', dtypeRaw, 'Выберите из списка: ' + DTYPE_LIST.join(', ') + ' (или оставьте пустым).'));
    const state = STATE_MAP[stateRaw];
    if (state === undefined) rowErrs.push(errOf(row, 'Статус', stateRaw, 'Выберите из списка: ' + STATE_LIST.join(', ') + ' (или оставьте пустым).'));

    const rec = {
      name: name, inn: inn, emails: emails, days: daysRaw === '' ? 0 : Number(daysRaw.replace(/\s/g, '').replace(',', '.')),
      dtype: dtype === undefined ? 'calendar' : dtype, state: state === undefined ? 'active' : state
    };

    if (rowErrs.length) { problems.push(...rowErrs); return; } /* строка с ошибками — дальше не проверяем дубликат */

    /* дубликаты: только для строк без других ошибок; совпадение названия без учёта регистра */
    const key = name.toLowerCase();
    if (used.has(key)) {
      dupCount++;
      const where = existing.has(key) ? 'уже есть в справочнике' : 'уже есть выше в этом файле';
      problems.push(errOf(row, 'Название', name, 'Дубликат: клиент с таким названием ' + where + '.'));
      return;
    }
    used.add(key);
    valid.push(rec);
  });

  return { valid: valid, problems: problems, dupCount: dupCount };
}

/* ============================== 4. ПРОВЕРКА ФАЙЛА (без записи) ============================== */
async function clientCheck(p) {
  const cid = cidOf(p);
  const rows = await parseClientsFile(p);
  if (!rows.length) throw new AppError('В файле нет ни одной заполненной строки. Заполните лист «Данные» и загрузите файл снова.');
  const res = validateClients(rows, cid);
  const LIMIT = 300;
  return {
    total: rows.length,
    okCount: res.valid.length,
    errCount: rows.length - res.valid.length,
    dupCount: res.dupCount,
    errors: res.problems.slice(0, LIMIT),
    truncated: res.problems.length > LIMIT
  };
}

/* ============================== 5. ЗАПИСЬ (транзакция) ============================== */
async function clientCommit(p) {
  const cid = cidOf(p);
  const rows = await parseClientsFile(p);
  if (!rows.length) throw new AppError('В файле нет ни одной заполненной строки. Заполните лист «Данные» и загрузите файл снова.');
  const res = validateClients(rows, cid);
  if (!res.valid.length) throw new AppError('Нет ни одной корректной строки — импортировать нечего. Исправьте ошибки в файле и загрузите его заново.');

  const filename = String(p.filename || 'файл').slice(0, 200);
  const logId = newId();
  /* одна транзакция: при любом сбое откатывается целиком — база не останется наполовину заполненной */
  tx(() => {
    const ins = db.prepare('INSERT INTO clients (id, name, inn, emails, deferral_days, deferral_type, state, created_at, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    res.valid.forEach(rec => {
      ins.run(newId(), rec.name, rec.inn, rec.emails.join(';'), rec.days, rec.dtype, rec.state, nowStr(), cid);
    });
    db.prepare('INSERT INTO import_logs (id, at, actor, filename, entity, total, added, skipped, errors, status, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(logId, nowStr(), actor(), filename, 'Клиенты', rows.length, res.valid.length, rows.length - res.valid.length, rows.length - res.valid.length, 'успешно', cid);
  });
  log('Импорт', logId, '', 'импорт клиентов', [
    { field: 'Клиенты', old: '', nw: res.valid.length + ' шт.' },
    { field: 'Файл', old: '', nw: filename }
  ]);
  return { id: logId, total: rows.length, added: res.valid.length, skipped: rows.length - res.valid.length };
}

/* ============================== 2б. ЛОГИСТЫ ============================== */
async function logistTemplate() {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'RUTEMO';

  const ws = wb.addWorksheet(SHEET_DATA, { views: [{ state: 'frozen', y: 1 }] });
  ws.columns = LOGIST_COLS.map(c => ({ key: c.key, width: c.width }));
  const head = ws.getRow(1);
  LOGIST_COLS.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.title;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F5496' } };
    cell.alignment = { vertical: 'middle', wrapText: true };
  });
  head.height = 22;
  /* выпадающий список «Статус» на 2000 строк вперёд (столбец 4) */
  for (let r = 2; r <= 2001; r++) {
    ws.getCell(r, 4).dataValidation = { type: 'list', allowBlank: true, formulae: ['"' + LOGIST_STATE_LIST.join(',') + '"'], showErrorMessage: true, errorStyle: 'warning', error: 'Выберите значение из списка: ' + LOGIST_STATE_LIST.join(', ') + ' (или оставьте пустым)' };
  }

  const wh = wb.addWorksheet(SHEET_HELP);
  wh.getColumn(1).width = 110;
  const lines = [
    'RUTEMO · Шаблон импорта логистов',
    '',
    'Как заполнить:',
    '1. Перейдите на лист «Данные» и заполняйте по одной строке на каждого логиста (начиная со 2-й строки).',
    '2. Не переименовывайте листы и не меняйте заголовки в первой строке — по ним система находит столбцы. Лишние столбцы добавлять не нужно.',
    '3. Поле со звёздочкой (*) обязательно: ФИО.',
    '4. «Телефон» и «Email» необязательны; если email указан — это должен быть корректный адрес.',
    '5. «Статус» выбирайте из выпадающего списка; если оставить пустым — будет «Активный».',
    '6. Сохраните файл в формате .xlsx (MS Excel: «Файл» → «Сохранить как» → «Книга Excel (.xlsx)»; LibreOffice сохраняет .xlsx по умолчанию).',
    '7. Вернитесь в RUTEMO: Справочник → Логисты → «Импорт из Excel» → «Выбрать файл» → «Проверить файл».',
    '',
    'Пример заполнения одной строки:',
    'ФИО: Пётр Смирнов',
    'Телефон: +7 912 345-67-89',
    'Email: smirnov@company.ru',
    'Статус: Активный (или Архив)',
    '',
    'Важно: в систему попадут только строки без ошибок. Перед записью система покажет список проблем по каждой строке, и вы решите, что делать: исправить файл или импортировать только корректные строки.'
  ];
  lines.forEach((t, i) => {
    const cell = wh.getCell(i + 1, 1);
    cell.value = t;
    cell.alignment = { wrapText: true, vertical: 'top' };
    if (i === 0) cell.font = { bold: true, size: 13 };
  });

  const buf = await wb.xlsx.writeBuffer();
  return { filename: 'RUTEMO-шаблон-логистов.xlsx', data: Buffer.from(buf).toString('base64') };
}

function validateLogists(rows, cid) {
  /* ФИО логистов этой компании — для проверки дубликатов со справочником */
  const existing = new Set(db.prepare('SELECT name FROM logists WHERE company_id = ?').all(cid).map(l => String(l.name).trim().toLowerCase()));
  const used = new Set(existing);
  const problems = [];
  const valid = [];
  let dupCount = 0;

  rows.forEach(r => {
    const v = r.vals, row = r.row;
    const name = norm(v.name), phone = norm(v.phone), email = norm(v.email), stateRaw = norm(v.state);
    const rowErrs = [];

    if (!name) rowErrs.push(errOf(row, 'ФИО', '', 'Обязательное поле: укажите ФИО логиста.'));
    if (email && !EMAIL_RE.test(email)) rowErrs.push(errOf(row, 'Email', email, 'Некорректный email.'));
    const state = LOGIST_STATE_MAP[stateRaw];
    if (state === undefined) rowErrs.push(errOf(row, 'Статус', stateRaw, 'Выберите из списка: ' + LOGIST_STATE_LIST.join(', ') + ' (или оставьте пустым).'));

    const rec = { name: name, phone: phone, email: email, state: state === undefined ? 'active' : state };

    if (rowErrs.length) { problems.push(...rowErrs); return; } /* строка с ошибками — дальше не проверяем дубликат */

    /* дубликаты: только для строк без других ошибок; совпадение ФИО без учёта регистра */
    const key = name.toLowerCase();
    if (used.has(key)) {
      dupCount++;
      const where = existing.has(key) ? 'уже есть в справочнике' : 'уже есть выше в этом файле';
      problems.push(errOf(row, 'ФИО', name, 'Дубликат: логист с таким ФИО ' + where + '.'));
      return;
    }
    used.add(key);
    valid.push(rec);
  });

  return { valid: valid, problems: problems, dupCount: dupCount };
}

async function logistCheck(p) {
  const cid = cidOf(p);
  const rows = await parseLogistsFile(p);
  if (!rows.length) throw new AppError('В файле нет ни одной заполненной строки. Заполните лист «Данные» и загрузите файл снова.');
  const res = validateLogists(rows, cid);
  const LIMIT = 300;
  return {
    total: rows.length,
    okCount: res.valid.length,
    errCount: rows.length - res.valid.length,
    dupCount: res.dupCount,
    errors: res.problems.slice(0, LIMIT),
    truncated: res.problems.length > LIMIT
  };
}

async function logistCommit(p) {
  const cid = cidOf(p);
  const rows = await parseLogistsFile(p);
  if (!rows.length) throw new AppError('В файле нет ни одной заполненной строки. Заполните лист «Данные» и загрузите файл снова.');
  const res = validateLogists(rows, cid);
  if (!res.valid.length) throw new AppError('Нет ни одной корректной строки — импортировать нечего. Исправьте ошибки в файле и загрузите его заново.');

  const filename = String(p.filename || 'файл').slice(0, 200);
  const logId = newId();
  /* одна транзакция: при любом сбое откатывается целиком */
  tx(() => {
    const ins = db.prepare('INSERT INTO logists (id, name, phone, email, state, company_id) VALUES (?, ?, ?, ?, ?, ?)');
    res.valid.forEach(rec => {
      ins.run(newId(), rec.name, rec.phone, rec.email, rec.state, cid);
    });
    db.prepare('INSERT INTO import_logs (id, at, actor, filename, entity, total, added, skipped, errors, status, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(logId, nowStr(), actor(), filename, 'Логисты', rows.length, res.valid.length, rows.length - res.valid.length, rows.length - res.valid.length, 'успешно', cid);
  });
  log('Импорт', logId, '', 'импорт логистов', [
    { field: 'Логисты', old: '', nw: res.valid.length + ' шт.' },
    { field: 'Файл', old: '', nw: filename }
  ]);
  return { id: logId, total: rows.length, added: res.valid.length, skipped: rows.length - res.valid.length };
}

/* ============================== 5в. РЕЙСЫ (Этап 2в) ============================== */
/* Рейсы импортируются как ЧЕРНОВИКИ (тот же путь, что и createTrip):
   номер присваивается автоматически (nextNumber), статус «Черновик»,
   время погрузки/выгрузки по умолчанию 12:00, города попадают в справочник городов.
   Клиент и логист ищутся по названию/ФИО в справочниках КОМПАНИИ (cid из сессии).
   Дубликаты для рейсов не проверяются: одинаковые клиент/маршрут/даты — нормальная ситуация. */
const TRIPCOLS = [
  { key: 'client', title: 'Клиент *',            width: 30 },
  { key: 'cat',    title: 'Категория',           width: 16 },
  { key: 'logist', title: 'Логист',              width: 26 },
  { key: 'from',   title: 'Город отправления *', width: 22 },
  { key: 'to',     title: 'Город назначения *',  width: 22 },
  { key: 'ldate',  title: 'Дата погрузки *',     width: 16 },
  { key: 'udate',  title: 'Дата выгрузки *',     width: 16 },
  { key: 'tariff', title: 'Тариф *',             width: 14 }
];
const parseTripsFile = p => parseXlsx(p, TRIPCOLS);

function isValidDate(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
/* Дата принимается в трёх видах: ячейка-дата Excel (cellText даёт ГГГГ-ММ-ДД),
   текст «ГГГГ-ММ-ДД» и текст «ДД.ММ.ГГГГ». Возвращает ГГГГ-ММ-ДД, '' если пусто, null если неверно. */
function parseDateAny(raw) {
  const s = norm(raw);
  if (!s) return '';
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return isValidDate(+m[1], +m[2], +m[3]) ? s : null;
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (m) {
    const y = +m[3], mo = +m[2], d = +m[1];
    if (!isValidDate(y, mo, d)) return null;
    return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }
  return null;
}

async function tripTemplate() {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'RUTEMO';

  const ws = wb.addWorksheet(SHEET_DATA, { views: [{ state: 'frozen', y: 1 }] });
  ws.columns = TRIPCOLS.map(c => ({ key: c.key, width: c.width }));
  const head = ws.getRow(1);
  TRIPCOLS.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.title;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F5496' } };
    cell.alignment = { vertical: 'middle', wrapText: true };
  });
  head.height = 22;
  /* выпадающий список «Категория» на 2000 строк вперёд (столбец 2) */
  for (let r = 2; r <= 2001; r++) {
    ws.getCell(r, 2).dataValidation = { type: 'list', allowBlank: true, formulae: ['"' + CATEGORIES.join(',') + '"'], showErrorMessage: true, errorStyle: 'warning', error: 'Выберите значение из списка: ' + CATEGORIES.join(', ') + ' (или оставьте пустым)' };
  }

  const wh = wb.addWorksheet(SHEET_HELP);
  wh.getColumn(1).width = 110;
  const lines = [
    'RUTEMO · Шаблон импорта рейсов',
    '',
    'Как заполнить:',
    '1. Перейдите на лист «Данные» и заполняйте по одной строке на каждый рейс (начиная со 2-й строки).',
    '2. Не переименовывайте листы и не меняйте заголовки в первой строке — по ним система находит столбцы. Лишние столбцы добавлять не нужно.',
    '3. Поля со звёздочкой (*) обязательны: Клиент, Город отправления, Город назначения, Дата погрузки, Дата выгрузки, Тариф.',
    '4. «Клиент» — точное название клиента из справочника (Справочник → Клиенты). Регистр букв не важен, но название должно совпадать целиком.',
    '5. «Логист» — точное ФИО из справочника (Справочник → Логисты). Указывайте только для категории «Экспедиция»; для «Собственный» оставьте пустым.',
    '6. «Категория» — выберите из выпадающего списка: Экспедиция (по умолчанию, если оставить пустым) или Собственный.',
    '7. Даты — в формате ДД.ММ.ГГГГ (например, 05.03.2025). Дата выгрузки не может быть раньше даты погрузки.',
    '8. «Тариф» — число больше 0 (можно с копейками: 35000,50).',
    '9. Все рейсы из файла создаются со статусом «Черновик»; номер присваивается автоматически, водителя и транспорт можно назначить позже в карточке рейса.',
    '10. Сохраните файл в формате .xlsx (MS Excel: «Файл» → «Сохранить как» → «Книга Excel (.xlsx)»; LibreOffice сохраняет .xlsx по умолчанию).',
    '11. Вернитесь в RUTEMO: Рейсы (Диспетчерская) → «Импорт из Excel» → «Выбрать файл» → «Проверить файл».',
    '',
    'Пример заполнения одной строки:',
    'Клиент: ООО «Ромашка»',
    'Категория: Экспедиция (или Собственный)',
    'Логист: Пётр Смирнов (только для «Экспедиция»)',
    'Город отправления: Москва',
    'Город назначения: Казань',
    'Дата погрузки: 05.03.2025',
    'Дата выгрузки: 07.03.2025',
    'Тариф: 35000',
    '',
    'Важно: в систему попадут только строки без ошибок. Перед записью система покажет список проблем по каждой строке, и вы решите, что делать: исправить файл или импортировать только корректные строки.'
  ];
  lines.forEach((t, i) => {
    const cell = wh.getCell(i + 1, 1);
    cell.value = t;
    cell.alignment = { wrapText: true, vertical: 'top' };
    if (i === 0) cell.font = { bold: true, size: 13 };
  });

  const buf = await wb.xlsx.writeBuffer();
  return { filename: 'RUTEMO-шаблон-рейсов.xlsx', data: Buffer.from(buf).toString('base64') };
}

function validateTrips(rows, cid) {
  /* справочники компании (cid из сессии): ключ — название/ФИО в нижнем регистре */
  const clients = {};
  db.prepare('SELECT id, name, state FROM clients WHERE company_id = ?').all(cid)
    .forEach(c => { const k = String(c.name).trim().toLowerCase(); if (k && !(k in clients)) clients[k] = c; });
  const logists = {};
  db.prepare('SELECT id, name, state FROM logists WHERE company_id = ?').all(cid)
    .forEach(l => { const k = String(l.name).trim().toLowerCase(); if (k && !(k in logists)) logists[k] = l; });

  const problems = [], valid = [];
  rows.forEach(r => {
    const v = r.vals, row = r.row;
    const clientRaw = norm(v.client), catRaw = norm(v.cat), logistRaw = norm(v.logist);
    const from = norm(v.from), to = norm(v.to), tariffRaw = norm(v.tariff);
    const ld = parseDateAny(v.ldate), ud = parseDateAny(v.udate);
    const rowErrs = [];

    if (!clientRaw) rowErrs.push(errOf(row, 'Клиент', '', 'Обязательное поле: укажите название клиента из справочника.'));
    else if (!(clientRaw.toLowerCase() in clients)) rowErrs.push(errOf(row, 'Клиент', clientRaw, 'Клиент не найден в справочнике — название должно совпадать с ним целиком (проверьте в Справочнике → Клиенты).'));
    else if (clients[clientRaw.toLowerCase()].state === 'archived') rowErrs.push(errOf(row, 'Клиент', clientRaw, 'Клиент в архиве и недоступен для новых рейсов.'));

    const cat = catRaw || CATEGORIES[0]; /* пусто → «Экспедиция» */
    if (CATEGORIES.indexOf(cat) < 0) rowErrs.push(errOf(row, 'Категория', catRaw, 'Выберите из списка: ' + CATEGORIES.join(', ') + ' (или оставьте пустым).'));

    if (logistRaw && cat === 'Собственный') rowErrs.push(errOf(row, 'Логист', logistRaw, 'Для категории «Собственный» логист не указывается — очистите это поле или выберите категорию «Экспедиция».'));
    else if (logistRaw) {
      const l = logists[logistRaw.toLowerCase()];
      if (!l) rowErrs.push(errOf(row, 'Логист', logistRaw, 'Логист не найден в справочнике — ФИО должно совпадать с ним целиком (проверьте в Справочнике → Логисты).'));
      else if (l.state === 'archived') rowErrs.push(errOf(row, 'Логист', logistRaw, 'Логист в архиве и недоступен для новых рейсов.'));
    }

    if (!from) rowErrs.push(errOf(row, 'Город отправления', '', 'Обязательное поле: укажите город отправления.'));
    if (!to) rowErrs.push(errOf(row, 'Город назначения', '', 'Обязательное поле: укажите город назначения.'));

    if (ld === null) rowErrs.push(errOf(row, 'Дата погрузки', norm(v.ldate), 'Укажите дату в формате ДД.ММ.ГГГГ, например 05.03.2025.'));
    else if (!ld) rowErrs.push(errOf(row, 'Дата погрузки', '', 'Обязательное поле: укажите дату погрузки в формате ДД.ММ.ГГГГ.'));
    if (ud === null) rowErrs.push(errOf(row, 'Дата выгрузки', norm(v.udate), 'Укажите дату в формате ДД.ММ.ГГГГ, например 12.03.2025.'));
    else if (!ud) rowErrs.push(errOf(row, 'Дата выгрузки', '', 'Обязательное поле: укажите дату выгрузки в формате ДД.ММ.ГГГГ.'));
    if (ld && ud && ud < ld) rowErrs.push(errOf(row, 'Дата выгрузки', norm(v.udate), 'Дата выгрузки не может быть раньше даты погрузки.'));

    if (tariffRaw === '') rowErrs.push(errOf(row, 'Тариф', '', 'Обязательное поле: укажите тариф — число больше 0.'));
    else {
      const tn = Number(tariffRaw.replace(/\s/g, '').replace(',', '.'));
      if (!isFinite(tn) || tn <= 0) rowErrs.push(errOf(row, 'Тариф', tariffRaw, 'Тариф должен быть числом больше 0, например 35000 или 35000,50.'));
    }

    if (rowErrs.length) { problems.push(...rowErrs); return; }

    const cl = clients[clientRaw.toLowerCase()];
    const lg = logistRaw ? logists[logistRaw.toLowerCase()] : null;
    valid.push({
      client_id: cl.id, category: cat, logist_id: lg ? lg.id : '',
      from_city: from, to_city: to, load_date: ld, unload_date: ud,
      tariff: round2(Number(tariffRaw.replace(/\s/g, '').replace(',', '.')))
    });
  });
  return { valid: valid, problems: problems, dupCount: 0 };
}

async function tripCheck(p) {
  const cid = cidOf(p);
  const rows = await parseTripsFile(p);
  if (!rows.length) throw new AppError('В файле нет ни одной заполненной строки. Заполните лист «Данные» и загрузите файл снова.');
  const res = validateTrips(rows, cid);
  const LIMIT = 300;
  return {
    total: rows.length,
    okCount: res.valid.length,
    errCount: rows.length - res.valid.length,
    dupCount: res.dupCount,
    errors: res.problems.slice(0, LIMIT),
    truncated: res.problems.length > LIMIT
  };
}

async function tripCommit(p) {
  const cid = cidOf(p);
  const rows = await parseTripsFile(p);
  if (!rows.length) throw new AppError('В файле нет ни одной заполненной строки. Заполните лист «Данные» и загрузите файл снова.');
  const res = validateTrips(rows, cid);
  if (!res.valid.length) throw new AppError('Нет ни одной корректной строки — импортировать нечего. Исправьте ошибки в файле и загрузите его заново.');

  const filename = String(p.filename || 'файл').slice(0, 200);
  const logId = newId();
  const ids = [];
  /* одна транзакция: при любом сбое откатывается целиком */
  tx(() => {
    const ins = db.prepare('INSERT INTO trips (id, number, client_id, category, logist_id, from_city, to_city, load_date, unload_date, tariff, status, created_at, updated_at, load_time, unload_time, rev, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    res.valid.forEach(rec => {
      const t = { id: newId(), number: nextNumber(cid), client_id: rec.client_id, category: rec.category,
        logist_id: rec.logist_id, from_city: rec.from_city, to_city: rec.to_city,
        load_date: rec.load_date, unload_date: rec.unload_date, tariff: rec.tariff,
        status: 'Черновик', created_at: nowStr(), updated_at: nowStr(), load_time: '12:00', unload_time: '12:00', rev: 1 };
      ins.run(t.id, t.number, t.client_id, t.category, t.logist_id, t.from_city, t.to_city, t.load_date, t.unload_date, t.tariff, t.status, t.created_at, t.updated_at, t.load_time, t.unload_time, t.rev, cid);
      ids.push(t.id);
      addHistory(t.id, '', 'Черновик', 'создание (импорт)');
    });
    /* города рейсов попадают в единый справочник городов компании (как при создании рейса) */
    const names = new Set();
    res.valid.forEach(rec => { [rec.from_city, rec.to_city].forEach(c => { const n = normCity(c); if (n) names.add(n); }); });
    const have = new Set(db.prepare('SELECT name FROM cities WHERE company_id = ?').all(cid).map(x => String(x.name).toLowerCase()));
    const insCity = db.prepare('INSERT INTO cities (id, name, company_id) VALUES (?, ?, ?)');
    names.forEach(n => { const k = n.toLowerCase(); if (!have.has(k)) { insCity.run(newId(), n, cid); have.add(k); } });

    db.prepare('INSERT INTO import_logs (id, at, actor, filename, entity, total, added, skipped, errors, status, company_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(logId, nowStr(), actor(), filename, 'Рейсы', rows.length, res.valid.length, rows.length - res.valid.length, rows.length - res.valid.length, 'успешно', cid);
  });
  log('Импорт', logId, '', 'импорт рейсов', [
    { field: 'Рейсы', old: '', nw: res.valid.length + ' шт.' },
    { field: 'Файл', old: '', nw: filename }
  ]);
  return { id: logId, total: rows.length, added: res.valid.length, skipped: rows.length - res.valid.length, ids: ids };
}

/* ============================== 6. ИСТОРИЯ ИМПОРТОВ ============================== */
function importHistory(p) {
  const cid = cidOf(p);
  const rows = db.prepare('SELECT id, at, actor, filename, entity, total, added, skipped, errors, status FROM import_logs WHERE company_id = ? ORDER BY at DESC, rowid DESC LIMIT 50').all(cid);
  return { rows: rows };
}

module.exports = { clientTemplate, clientCheck, clientCommit, logistTemplate, logistCheck, logistCommit, tripTemplate, tripCheck, tripCommit, importHistory };
