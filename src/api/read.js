'use strict';
/* ============================== Дельты и bootstrap (аналог delta_, bootstrap_, getTrip_) ============================== */

const { db } = require('../../db');
const { STATUSES, CATEGORIES, LABELS } = require('../constants');
const { loadCtx } = require('../ctx');
const { allowedTargets, requiredKeys } = require('../rules');
const { tripDto, clientDto, logistDto, payDto, histDto, taskDto,
  tasksList, trashList, filtersList, findTrip,
  driversList, carriersList, vehiclesList, trailersList } = require('../dto');
const { getSettings, getLastUi } = require('../settings');
const { citiesList } = require('./cities');
const { todayStr } = require('../dates');
const { AppError } = require('../apperror');

/* Собирает только изменившиеся данные для клиента (см. applyDelta в Index.html). */
function delta(sp) {
  const ctx = loadCtx(), d = {}, ids = (sp.trips || []).slice();
  if (sp.clientTrips) ctx.trips.forEach(t => { if (t.client_id === sp.clientTrips) ids.push(t.id); });
  if (sp.logistTrips) ctx.trips.forEach(t => { if (t.logist_id === sp.logistTrips) ids.push(t.id); });
  if (ids.length) {
    const set = {};
    ids.forEach(i => { set[i] = true; });
    d.trips = ctx.trips.filter(t => set[t.id]).map(t => tripDto(t, ctx));
  }
  const own = {};
  (sp.trips || []).forEach(i => { own[i] = true; });
  if (sp.payments) {
    d.payments = {};
    (sp.trips || []).forEach(i => { d.payments[i] = []; });
    ctx.payments.forEach(p => { if (own[p.trip_id]) d.payments[p.trip_id].push(payDto(p)); });
  }
  if (sp.history) {
    d.history = {};
    (sp.trips || []).forEach(i => { d.history[i] = []; });
    db.prepare('SELECT * FROM trip_history').all().forEach(h => { if (own[h.trip_id]) d.history[h.trip_id].push(histDto(h)); });
  }
  if (sp.remove) d.removeTrips = sp.remove;
  if (sp.tasks) d.tasks = tasksList(ctx);
  if (sp.trash) d.trash = trashList(ctx);
  if (sp.clients) d.clients = ctx.clients.map(clientDto);
  if (sp.logists) d.logists = ctx.logists.map(logistDto);
  if (sp.drivers) d.drivers = driversList();
  if (sp.carriers) d.carriers = carriersList();
  if (sp.vehicles) d.vehicles = vehiclesList();
  if (sp.trailers) d.trailers = trailersList();
  if (sp.filters) d.filters = filtersList();
  if (sp.cities) d.cities = citiesList();
  return d;
}

/* Полный снапшот при входе. Правила переходов — единый источник истины на сервере. */
function bootstrap() {
  const ctx = loadCtx();
  const lastUi = getLastUi();
  const trans = {}, reqMap = {};
  STATUSES.forEach(st => {
    trans[st] = allowedTargets(st);
    reqMap[st] = {};
    trans[st].forEach(to => {
      reqMap[st][to] = { own: requiredKeys(st, to, 'Собственный'), exp: requiredKeys(st, to, 'Экспедиция') };
    });
  });
  return {
    today: todayStr(), labels: LABELS, statuses: STATUSES, categories: CATEGORIES,
    trips: ctx.trips.map(t => tripDto(t, ctx)), trash: trashList(ctx),
    clients: ctx.clients.map(clientDto), logists: ctx.logists.map(logistDto), filters: filtersList(),
    drivers: driversList(), carriers: carriersList(), vehicles: vehiclesList(), trailers: trailersList(),
    cities: citiesList(),
    payments: ctx.payments.map(payDto),
    history: db.prepare('SELECT * FROM trip_history').all().filter(h => ctx.live[h.trip_id]).map(histDto),
    tasks: tasksList(ctx), trans, reqMap,
    settings: getSettings(), lastUi
  };
}

/* Карточка рейса: сам рейс + платежи + история статусов + доступные переходы. */
function getTrip(p) {
  const ctx = loadCtx();
  const t = findTrip(p.id);
  return {
    trip: tripDto(t, ctx),
    payments: ctx.payments.filter(x => x.trip_id === t.id).map(x => ({ id: x.id, amount: x.amount, date: x.date }))
      .sort((a, b) => (a.date < b.date ? -1 : 1)),
    history: db.prepare('SELECT * FROM trip_history WHERE trip_id = ?').all(t.id)
      .map(h => ({ from: h.from_status, to: h.to_status, source: h.source, at: h.at }))
      .sort((a, b) => (a.at < b.at ? 1 : -1)),
    transitions: allowedTargets(t.status)
  };
}

module.exports = { delta, bootstrap, getTrip, AppError };
