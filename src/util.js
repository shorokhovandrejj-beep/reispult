'use strict';
/* ============================== Мелкие утилиты (аналог round2_, str_, newId_) ============================== */

const crypto = require('crypto');

const round2 = n => Math.round(n * 100) / 100;
const str = v => (v === null || v === undefined ? '' : String(v)).trim();
const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

module.exports = { round2, str, newId, EMAIL_RE };
