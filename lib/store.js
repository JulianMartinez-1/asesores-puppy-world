'use strict';
/* Almacenamiento: Upstash Redis (producción, por REST con fetch) o memoria (solo para pruebas locales con PW_STORE=memory).
   El turno se calcula con un script Lua para que dos visitantes al mismo tiempo nunca reciban el mismo asesor por carrera.

   Datos de estadísticas (por día, en hora de Colombia), se guardan 400 días:
     pw:day:AAAA-MM-DD   asesor → consultas del día   (y «oficial» = las que fueron a la línea oficial)
     pw:dpl:AAAA-MM-DD   «asesor|botón» → consultas    (de qué botón del sitio llegaron)
     pw:dh:AAAA-MM-DD    «asesor|hora» → consultas     (hora del día 0–23)
     pw:ev:AAAA-MM-DD    lista con cada consulta del día (hora exacta, asesor, botón), hasta 3.000 por día
     pw:names            asesor → último nombre conocido (para que un asesor eliminado siga apareciendo con su nombre) */
const { cleanConfig, nextAdvisor, DEFAULT_FALLBACK } = require('./advisors');
const { cleanTracking, EMPTY: TRK_EMPTY } = require('./tracking');

const K_CFG = 'pw:cfg', K_LAST = 'pw:last', K_CNT = 'pw:counts', K_LASTAT = 'pw:lastat', K_LOG = 'pw:log', K_DAYP = 'pw:day:';
const K_DPL = 'pw:dpl:', K_DH = 'pw:dh:', K_EV = 'pw:ev:', K_NAMES = 'pw:names';
const LOG_MAX = 60, K_TRK = 'pw:track', EV_MAX = 3000, KEEP = 400 * 86400;
const CO = 5 * 3600e3; /* Colombia = UTC-5, sin horario de verano */
const dateOf = ts => new Date((ts || Date.now()) - CO).toISOString().slice(0, 10);
const hourOf = ts => new Date((ts || Date.now()) - CO).getUTCHours();
/* día en hora de Colombia (UTC-5), para el contador «hoy» */
const dayKey = ts => K_DAYP + dateOf(ts);
const cleanPl = v => String(v == null ? '' : v).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);

const LUA_PICK = [
  "local raw = redis.call('GET', KEYS[1])",
  "if not raw then return '' end",
  "local cfg = cjson.decode(raw)",
  "local a = cfg.advisors",
  "if type(a) ~= 'table' then return '' end",
  "local n = #a",
  "if n == 0 then return '' end",
  "local last = tonumber(redis.call('GET', KEYS[2]) or '0') or 0",
  "for i = 1, n do",
  "  local j = ((last + i - 1) % n) + 1",
  "  local x = a[j]",
  "  if x.active and not x.busy then",
  "    local pl = ARGV[2]",
  "    if pl == '' then pl = 'sitio' end",
  "    redis.call('SET', KEYS[2], j)",
  "    redis.call('HINCRBY', KEYS[3], x.id, 1)",
  "    redis.call('HINCRBY', KEYS[4], x.id, 1)",
  "    redis.call('EXPIRE', KEYS[4], " + KEEP + ")",
  "    redis.call('HSET', KEYS[5], x.id, ARGV[1])",
  "    local ev = cjson.encode({t = tonumber(ARGV[1]), id = x.id, name = x.name, pl = ARGV[2]})",
  "    redis.call('LPUSH', KEYS[6], ev)",
  "    redis.call('LTRIM', KEYS[6], 0, " + (LOG_MAX - 1) + ")",
  "    redis.call('HINCRBY', KEYS[7], x.id .. '|' .. pl, 1)",
  "    redis.call('EXPIRE', KEYS[7], " + KEEP + ")",
  "    redis.call('HINCRBY', KEYS[8], x.id .. '|' .. ARGV[3], 1)",
  "    redis.call('EXPIRE', KEYS[8], " + KEEP + ")",
  "    redis.call('LPUSH', KEYS[9], ev)",
  "    redis.call('LTRIM', KEYS[9], 0, " + (EV_MAX - 1) + ")",
  "    redis.call('EXPIRE', KEYS[9], " + KEEP + ")",
  "    redis.call('HSET', KEYS[10], x.id, x.name)",
  "    return cjson.encode({id = x.id, name = x.name, number = x.number})",
  "  end",
  "end",
  "return ''"
].join('\n');

const LUA_FB = [
  "local pl = ARGV[2]",
  "if pl == '' then pl = 'sitio' end",
  "redis.call('HINCRBY', KEYS[1], 'oficial', 1)",
  "redis.call('EXPIRE', KEYS[1], " + KEEP + ")",
  "local ev = cjson.encode({t = tonumber(ARGV[1]), id = '', name = ARGV[3], pl = ARGV[2], fb = true})",
  "redis.call('LPUSH', KEYS[2], ev)",
  "redis.call('LTRIM', KEYS[2], 0, " + (LOG_MAX - 1) + ")",
  "redis.call('HINCRBY', KEYS[3], 'oficial|' .. pl, 1)",
  "redis.call('EXPIRE', KEYS[3], " + KEEP + ")",
  "redis.call('HINCRBY', KEYS[4], 'oficial|' .. ARGV[4], 1)",
  "redis.call('EXPIRE', KEYS[4], " + KEEP + ")",
  "redis.call('LPUSH', KEYS[5], ev)",
  "redis.call('LTRIM', KEYS[5], 0, " + (EV_MAX - 1) + ")",
  "redis.call('EXPIRE', KEYS[5], " + KEEP + ")",
  "return 1"
].join('\n');

const toObj = (a, num) => { const o = {}; if (Array.isArray(a)) { for (let i = 0; i < a.length; i += 2) o[a[i]] = num ? +a[i + 1] : a[i + 1]; } else if (a) Object.keys(a).forEach(k => { o[k] = num ? +a[k] : a[k]; }); return o; };
const toEvents = a => (a || []).map(x => { try { return typeof x === 'string' ? JSON.parse(x) : x; } catch (e) { return null; } }).filter(Boolean);

function upstash(url, token) {
  async function cmd(args) {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error('Base de datos: ' + (j.error || r.status));
    return j.result;
  }
  /* varias lecturas en una sola petición (Upstash /pipeline), de a 400 para no pasarse del tamaño máximo */
  async function pipeline(cmds) {
    const out = [];
    for (let i = 0; i < cmds.length; i += 400) {
      const part = cmds.slice(i, i + 400);
      const r = await fetch(url + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(part) });
      const j = await r.json().catch(() => null);
      if (!r.ok || !Array.isArray(j)) throw new Error('Base de datos: ' + ((j && j.error) || r.status));
      j.forEach(x => { if (x && x.error) throw new Error('Base de datos: ' + x.error); out.push(x ? x.result : null); });
    }
    return out;
  }
  return {
    kind: 'redis',
    get: k => cmd(['GET', k]),
    set: (k, v) => cmd(['SET', k, v]),
    del: k => cmd(['DEL', k]),
    hgetall: async k => toObj(await cmd(['HGETALL', k]), true),
    hgetallStr: async k => toObj(await cmd(['HGETALL', k]), false),
    lrange: async (k, n) => toEvents(await cmd(['LRANGE', k, 0, n - 1])),
    pipeline: pipeline,
    pickRaw: async (ts, pl) => { const d = dateOf(ts); const r = await cmd(['EVAL', LUA_PICK, 10, K_CFG, K_LAST, K_CNT, K_DAYP + d, K_LASTAT, K_LOG, K_DPL + d, K_DH + d, K_EV + d, K_NAMES, String(ts), pl, String(hourOf(ts))]); return r ? JSON.parse(r) : null; },
    fbRaw: async (ts, pl, name) => { const d = dateOf(ts); return cmd(['EVAL', LUA_FB, 5, K_DAYP + d, K_LOG, K_DPL + d, K_DH + d, K_EV + d, String(ts), pl, name, String(hourOf(ts))]); }
  };
}

/* Memoria: misma forma que Redis (hashes y listas por clave), solo para probar en el computador. */
function memory() {
  const m = (global.__pwMem2 = global.__pwMem2 || { kv: {}, h: {}, l: {} });
  const hinc = (k, f, n) => { m.h[k] = m.h[k] || {}; m.h[k][f] = (+m.h[k][f] || 0) + (n || 1); };
  const push = (k, v, max) => { m.l[k] = m.l[k] || []; m.l[k].unshift(JSON.stringify(v)); if (m.l[k].length > max) m.l[k].length = max; };
  const run = c => { const op = String(c[0]).toUpperCase(); if (op === 'HGETALL') return Object.assign({}, m.h[c[1]] || {}); if (op === 'LRANGE') return (m.l[c[1]] || []).slice(+c[2], +c[3] + 1); if (op === 'GET') return c[1] in m.kv ? m.kv[c[1]] : null; throw new Error('No soportado en memoria: ' + op); };
  return {
    kind: 'memory',
    get: async k => (k in m.kv ? m.kv[k] : null),
    set: async (k, v) => { m.kv[k] = String(v); return 'OK'; },
    del: async k => { delete m.kv[k]; delete m.h[k]; delete m.l[k]; return 1; },
    hgetall: async k => toObj(Object.assign({}, m.h[k] || {}), true),
    hgetallStr: async k => toObj(Object.assign({}, m.h[k] || {}), false),
    lrange: async (k, n) => toEvents((m.l[k] || []).slice(0, n)),
    pipeline: async cmds => cmds.map(run),
    fbRaw: async (ts, pl, name) => {
      const d = dateOf(ts), p = pl || 'sitio', ev = { t: ts, id: '', name: name, pl: pl, fb: true };
      hinc(K_DAYP + d, 'oficial'); push(K_LOG, ev, LOG_MAX); hinc(K_DPL + d, 'oficial|' + p); hinc(K_DH + d, 'oficial|' + hourOf(ts)); push(K_EV + d, ev, EV_MAX); return 1;
    },
    pickRaw: async (ts, pl) => {
      const raw = m.kv[K_CFG]; if (!raw) return null;
      const cfg = JSON.parse(raw); const r = nextAdvisor(cfg.advisors || [], +(m.kv[K_LAST] || 0));
      if (!r) return null;
      const x = r.advisor, d = dateOf(ts), p = pl || 'sitio', ev = { t: ts, id: x.id, name: x.name, pl: pl };
      m.kv[K_LAST] = String(r.index); hinc(K_CNT, x.id); hinc(K_DAYP + d, x.id);
      m.h[K_LASTAT] = m.h[K_LASTAT] || {}; m.h[K_LASTAT][x.id] = String(ts);
      push(K_LOG, ev, LOG_MAX); hinc(K_DPL + d, x.id + '|' + p); hinc(K_DH + d, x.id + '|' + hourOf(ts)); push(K_EV + d, ev, EV_MAX);
      m.h[K_NAMES] = m.h[K_NAMES] || {}; m.h[K_NAMES][x.id] = x.name;
      return { id: x.id, name: x.name, number: x.number };
    }
  };
}

let cached;
function db() {
  if (cached) return cached;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) cached = upstash(url.replace(/\/+$/, ''), token);
  else if (process.env.PW_STORE === 'memory') cached = memory();
  else { const e = new Error('Falta conectar la base de datos (Upstash Redis). Mira el paso 3 del LEEME.'); e.code = 'NO_DB'; throw e; }
  return cached;
}
function resetCache() { cached = null; }

async function readConfig() {
  const raw = await db().get(K_CFG);
  if (!raw) return { advisors: [], fallback: Object.assign({}, DEFAULT_FALLBACK), updated: null };
  try { const c = JSON.parse(raw); c.advisors = c.advisors || []; c.fallback = c.fallback || Object.assign({}, DEFAULT_FALLBACK); return c; } catch (e) { return { advisors: [], fallback: Object.assign({}, DEFAULT_FALLBACK), updated: null }; }
}
async function saveConfig(input) {
  const cfg = cleanConfig(input);
  /* si se quitó a quien tenía el turno, el puntero se acomoda para no saltarse a nadie */
  const last = +((await db().get(K_LAST)) || 0);
  if (last > cfg.advisors.length) await db().set(K_LAST, 0);
  await db().set(K_CFG, JSON.stringify(cfg));
  return cfg;
}
async function setBusy(id, busy) {
  const cfg = await readConfig(); const a = cfg.advisors.find(x => x.id === id);
  if (!a) throw new Error('No encontré a ese asesor.');
  a.busy = !!busy; cfg.updated = new Date().toISOString();
  await db().set(K_CFG, JSON.stringify(cfg));
  return cfg;
}
async function readTracking() {
  const raw = await db().get(K_TRK);
  if (!raw) return Object.assign({}, TRK_EMPTY);
  try { return Object.assign({}, TRK_EMPTY, JSON.parse(raw)); } catch (e) { return Object.assign({}, TRK_EMPTY); }
}
async function saveTracking(input) { const t = cleanTracking(input); await db().set(K_TRK, JSON.stringify(t)); return t; }
async function pick(pl) { return db().pickRaw(Date.now(), cleanPl(pl)); }
/* nadie disponible: la consulta va a la línea oficial y también queda anotada */
async function logFallback(pl, name) { try { await db().fbRaw(Date.now(), cleanPl(pl), String(name || 'Línea oficial').slice(0, 60)); } catch (e) { /* anotar es secundario */ } }
async function state() {
  const cfg = await readConfig(); const last = +((await db().get(K_LAST)) || 0); const counts = await db().hgetall(K_CNT);
  const nx = nextAdvisor(cfg.advisors, last);
  const today = await db().hgetall(dayKey(Date.now())); const lastat = await db().hgetallStr(K_LASTAT); const log = await db().lrange(K_LOG, 30);
  const lastAdv = last >= 1 && last <= cfg.advisors.length ? cfg.advisors[last - 1] : null;
  return { advisors: cfg.advisors, fallback: cfg.fallback, updated: cfg.updated, last: last, lastId: lastAdv ? lastAdv.id : null, next: nx ? nx.advisor.id : null, counts: counts, today: today, lastAt: lastat, log: log, now: Date.now(), store: db().kind };
}
/* «Reiniciar contadores» deja en cero lo que se ve en Resumen (total, hoy, últimas consultas). El historial por fechas de Estadísticas se conserva. */
async function resetCounts() { const d = db(); await d.del(K_CNT); await d.del(K_LASTAT); await d.del(K_LOG); await d.del(dayKey(Date.now())); }

/* ---------- Estadísticas ---------- */
const RE_D = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
function dayList(from, to) { const out = []; for (let d = from; d <= to && out.length < 400; d = addDays(d, 1)) out.push(d); return out; }
function cleanRange(q) {
  const today = dateOf(Date.now());
  let from = RE_D.test(q.from || '') ? q.from : addDays(today, -6), to = RE_D.test(q.to || '') ? q.to : today;
  if (isNaN(Date.parse(from)) || isNaN(Date.parse(to))) { const e = new Error('Fecha no válida.'); e.status = 400; throw e; }
  if (from > to) { const t = from; from = to; to = t; }
  if (to > today) to = today;
  if (from > to) from = to;
  if (dayList(from, to).length > 366) { const e = new Error('Elige un rango de máximo 366 días.'); e.status = 400; throw e; }
  if (addDays(today, -400) > from) { const e = new Error('Solo se guardan los últimos 400 días.'); e.status = 400; throw e; }
  return { from, to };
}

/* Suma por día / asesor / botón / hora, con filtro opcional por asesor (id u «oficial») y por botón del sitio. */
async function stats(q) {
  q = q || {};
  const { from, to } = cleanRange(q);
  const adv = String(q.adv || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  const pl = cleanPl(q.pl);
  const days = dayList(from, to), n = days.length;
  const prevTo = addDays(from, -1), prevFrom = addDays(from, -n), prev = dayList(prevFrom, prevTo);
  const wantEv = n <= 62;
  const cmds = [];
  days.forEach(d => { cmds.push(['HGETALL', K_DAYP + d], ['HGETALL', K_DPL + d], ['HGETALL', K_DH + d]); if (wantEv) cmds.push(['LRANGE', K_EV + d, 0, EV_MAX - 1]); });
  prev.forEach(d => { cmds.push(pl ? ['HGETALL', K_DPL + d] : ['HGETALL', K_DAYP + d]); });
  cmds.push(['HGETALL', K_NAMES]);
  const res = await db().pipeline(cmds);
  const cfg = await readConfig();

  let i = 0; const series = [], byAdv = {}, byPl = {}, hours = new Array(24).fill(0); let events = [], total = 0, detailDays = 0;
  const okAdv = id => !adv || id === adv;
  for (const d of days) {
    const day = toObj(res[i++], true), dpl = toObj(res[i++], true), dh = toObj(res[i++], true), ev = wantEv ? toEvents(res[i++]) : [];
    const by = {};
    if (Object.keys(dpl).length) detailDays++;
    if (pl) {
      Object.keys(dpl).forEach(f => { const p = f.split('|'); if (p[1] === pl && okAdv(p[0])) by[p[0]] = (by[p[0]] || 0) + dpl[f]; });
    } else {
      Object.keys(day).forEach(id => { if (okAdv(id)) by[id] = (by[id] || 0) + day[id]; });
    }
    Object.keys(dpl).forEach(f => { const p = f.split('|'); if (okAdv(p[0]) && (!pl || p[1] === pl)) byPl[p[1]] = (byPl[p[1]] || 0) + dpl[f]; });
    if (!pl) Object.keys(dh).forEach(f => { const p = f.split('|'); if (okAdv(p[0])) hours[+p[1]] += dh[f]; });
    let t = 0; Object.keys(by).forEach(id => { t += by[id]; byAdv[id] = (byAdv[id] || 0) + by[id]; });
    total += t; series.push({ d: d, total: t, by: by });
    if (wantEv) ev.forEach(e => { const id = e.fb ? 'oficial' : e.id; const p = e.pl || 'sitio'; if (okAdv(id) && (!pl || p === pl)) events.push(e); });
  }
  /* con filtro de botón, la hora sale de cada consulta (es el único lugar donde están juntos botón y hora) */
  if (pl && wantEv) events.forEach(e => { hours[hourOf(e.t)]++; });
  let prevTotal = 0;
  for (const d of prev) { const h = toObj(res[i++], true); Object.keys(h).forEach(f => { if (pl) { const p = f.split('|'); if (p[1] === pl && okAdv(p[0])) prevTotal += h[f]; } else if (okAdv(f)) prevTotal += h[f]; }); }
  const names = toObj(res[i++], false);
  cfg.advisors.forEach(a => { names[a.id] = a.name; });
  names.oficial = (cfg.fallback && cfg.fallback.name) || 'Línea oficial';
  events.sort((a, b) => b.t - a.t);
  const evTotal = events.length; if (events.length > 1500) events = events.slice(0, 1500);
  return {
    from, to, days: n, adv, pl, total, prevTotal, prevFrom, prevTo,
    series, byAdv, byPl, hours, names,
    advisors: cfg.advisors.map(a => ({ id: a.id, name: a.name, active: a.active })),
    events: wantEv ? events : null, eventsTotal: wantEv ? evTotal : null, eventsCut: wantEv && evTotal > events.length,
    detailDays, today: dateOf(Date.now()), now: Date.now()
  };
}

module.exports = { readTracking, saveTracking, db, resetCache, readConfig, saveConfig, setBusy, pick, logFallback, state, resetCounts, stats, cleanRange, dateOf, hourOf, LUA_PICK, LUA_FB, K_CFG, K_LAST, K_CNT, K_LASTAT, K_LOG, dayKey };
