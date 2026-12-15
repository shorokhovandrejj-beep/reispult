'use strict';
/* ============================== ИМПОРТ ИЗ EXCEL (SaaS) ==============================
   Этап 2а: КЛИЕНТЫ (Справочник → вкладка «Клиенты»), Этап 2б: ЛОГИСТЫ (Справочник → вкладка «Логисты»).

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
const { newId, EMAIL_RE } = require('../util');
const { nowStr } = require('../dates');
const { log, actor } = require('../journal');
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

/* ============================== 6. ИСТОРИЯ ИМПОРТОВ ============================== */
function importHistory(p) {
  const cid = cidOf(p);
  const rows = db.prepare('SELECT id, at, actor, filename, entity, total, added, skipped, errors, status FROM import_logs WHERE company_id = ? ORDER BY at DESC, rowid DESC LIMIT 50').all(cid);
  return { rows: rows };
}

module.exports = { clientTemplate, clientCheck, clientCommit, logistTemplate, logistCheck, logistCommit, importHistory };
