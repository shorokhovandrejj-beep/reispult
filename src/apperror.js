'use strict';
/* ============================== Ошибки приложения (аналог AppError) ============================== */

class AppError extends Error {
  constructor(message, missing, code) {
    super(message);
    this.name = 'AppError';
    this.missing = missing || null;
    this.code = code || null;
  }
}

module.exports = { AppError };
