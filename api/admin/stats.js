'use strict';
/* Estadísticas del panel: consultas por día, por asesor, por botón del sitio y por hora, con filtros de fecha, asesor y botón. */
const { cors, send, fail, query } = require('../../lib/http');
const { requireAuth } = require('../../lib/auth');
const store = require('../../lib/store');
module.exports = async (req, res) => {
  if (cors(req, res, 'GET,OPTIONS')) return;
  try {
    requireAuth(req);
    if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'Método no permitido.' });
    send(res, 200, Object.assign({ ok: true }, await store.stats(query(req))));
  } catch (e) { fail(res, e); }
};
