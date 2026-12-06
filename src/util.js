'use strict';
/* ============================== Мелкие утилиты (аналог round2_, str_, newId_) ============================== */

const crypto = require('crypto');

const round2 = n => Math.round(n * 100) / 100;
const str = v => (v === null || v === undefined ? '' : String(v)).trim();
const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/* ---------- Нормализация ввода (справочники водителей и транспорта, ЭТАП 2) ---------- */

/* Одно слово: «иванов» -> «Иванов», «ИВАНОВ» -> «Иванов».
   Смешанный регистр (бренды, «ТрансЛайн») не трогаем. */
const capWord = w => {
  if (!w) return w;
  if (!/[a-zа-яё]/i.test(w)) return w; // цифры/скобки/тире — как есть
  const isAllUpper = w.length > 1 && w === w.toUpperCase();
  if (isAllUpper) return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  if (w === w.toLowerCase()) return w.charAt(0).toUpperCase() + w.slice(1);
  return w;
};

/* ФИО: «иванов сергей александрович» -> «Иванов Сергей Александрович».
   Убирает лишние/двойные пробелы, корректно работает с кириллицей и «ё». */
const normFio = s => str(s).replace(/\s+/g, ' ').split(' ').filter(Boolean).map(capWord).join(' ');

/* Латинские «двойники» -> русские буквы (допустимые буквы госномеров РФ по ГОСТ). */
const PLATE_HOMOGLYPHS = { A: 'А', B: 'В', E: 'Е', K: 'К', M: 'М', H: 'Н', O: 'О', P: 'Р', C: 'С', T: 'Т', X: 'Х', Y: 'У' };

/* Госномер: «а 123 вс 152» -> «А123ВС152» (верхний регистр, без пробелов и разделителей). */
const normPlate = s =>
  str(s).toUpperCase().replace(/[\s\-._/\\]/g, '').replace(/[ABEKMHOPCTXY]/g, ch => PLATE_HOMOGLYPHS[ch]);

/* Форматы регистрационных знаков РФ:
   авто:    А123ВС77 / А123ВС777  (буква + 3 цифры + 2 буквы + 2-3 цифры региона)
   прицеп:  ВЕ45677 / ВЕ456777    (2 буквы + 4 цифры + 2-3 цифры региона) */
const PLATE_AUTO_RE = /^[АВЕКМНОРСТУХ]\d{3}[АВЕКМНОРСТУХ]{2}\d{2,3}$/;
const PLATE_TRAILER_RE = /^[АВЕКМНОРСТУХ]{2}\d{4}\d{2,3}$/;

module.exports = { round2, str, newId, EMAIL_RE, normFio, normPlate, PLATE_AUTO_RE, PLATE_TRAILER_RE };
