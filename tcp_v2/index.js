// API v2: telemetría TM/V1 recibida por TCP en la pasarela y reenviada a Render por HTTPS.
// Se monta junto al backend ThingSpeak existente sin modificar sus rutas (/api/estado, /api/historial, ...).
//
//  POST /api/v2/ingesta            (pasarela -> Render; Authorization: Bearer <token>)
//  POST /api/v2/pasarela/latido    (pasarela -> Render; estado de conexiones TCP)
//  GET  /api/v2/salud              almacenamiento, contadores, versión
//  GET  /api/v2/estado             última medición por tren:nodo + estado de la pasarela
//  GET  /api/v2/mediciones         historial (?desde_id=&limite=&corrida=&tren=&nodo=&orden=asc|desc)
//  GET  /api/v2/corridas           corridas con recibidas, duplicados, huecos de secuencia
//  GET  /api/v2/metricas           tasa de almacenamiento y latencias pasarela->Render
"use strict";
const crypto = require("crypto");
const express = require("express");
const { revisarTrama } = require("./tm");
const { crearAlmacen } = require("./almacen");

// Hash SHA-256 del token de ingesta. El token NO está en el repositorio (solo en la pasarela).
// Se puede sustituir con la variable INGESTA_TOKEN_SHA256 (varios separados por comas).
// Sin token predefinido: toda ingesta requiere configuración privada en Render.
const HASH_TOKEN_POR_OMISION = "";
const MAX_LOTE = 200;
const PASARELA_CADUCA_MS = 20000;   // sin latido en 20 s -> pasarela desconectada

function hashesValidos() {
  const v = process.env.INGESTA_TOKEN_SHA256 || HASH_TOKEN_POR_OMISION;
  return v.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
}

function autorizado(req) {
  const h = req.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/.exec(h);
  if (!m) return false;
  const dig = crypto.createHash("sha256").update(m[1]).digest();
  return hashesValidos().some(x => {
    const b = Buffer.from(x, "hex");
    return b.length === dig.length && crypto.timingSafeEqual(b, dig);
  });
}

function montar(app) {
  const almacen = crearAlmacen();
  const arranque = Date.now();
  const cont = { lotes: 0, recibidas: 0, guardadas: 0, duplicadas: 0, rechazadas: 0, crc_mal: 0, no_autorizadas: 0, errores_bd: 0 };
  const pasarelas = {};          // id -> { latido_ms, datos }
  const ultimasIngestas = [];    // { ms, n, dur_ms, rx_a_guardado_ms[] } para métricas
  const r = express.Router();
  r.use(express.json({ limit: "512kb" }));

  r.post("/ingesta", async (req, res) => {
    const t0 = Date.now();
    if (!autorizado(req)) { cont.no_autorizadas++; return res.status(401).json({ error: "no autorizado" }); }
    if (!almacen) return res.status(503).json({ error: "sin almacenamiento: no se confirma nada" });
    const b = req.body || {};
    const regs = Array.isArray(b.registros) ? b.registros : null;
    if (!regs || regs.length === 0 || regs.length > MAX_LOTE) return res.status(400).json({ error: `registros: 1..${MAX_LOTE}` });
    const pasarela = typeof b.pasarela === "string" ? b.pasarela.slice(0, 40) : "desconocida";
    const validos = [], resultados = new Array(regs.length);
    regs.forEach((x, i) => {
      cont.recibidas++;
      const v = revisarTrama(x && x.trama);
      if (!v.ok) { cont.rechazadas++; resultados[i] = { estado: "rechazado", motivo: v.motivo }; return; }
      if (!v.datos.crc_ok) { cont.crc_mal++; resultados[i] = { corrida: v.datos.corrida, seq: v.datos.seq, estado: "rechazado", motivo: "crc" }; return; }
      v.datos.trama = x.trama;
      v.datos._meta = { rx_ms: Number(x.rx_ms), conexion: Number.isInteger(x.conexion) ? x.conexion : null };
      validos.push({ i, d: v.datos });
    });
    try {
      let guardado_ms = Date.now();
      if (validos.length) {
        const out = await almacen.insertarLote(validos.map(o => o.d), { pasarela });
        guardado_ms = out.guardado_ms;
        out.resultados.forEach((o, k) => {
          resultados[validos[k].i] = o;
          if (o.estado === "guardado") cont.guardadas++; else cont.duplicadas++;
        });
        const lat = validos.map(o => guardado_ms - o.d._meta.rx_ms).filter(Number.isFinite);
        ultimasIngestas.push({ ms: guardado_ms, n: validos.length, dur_ms: guardado_ms - t0, lat });
        while (ultimasIngestas.length > 2000) ultimasIngestas.shift();
      }
      cont.lotes++;
      res.json({ guardado_ms, almacen: almacen.tipo, resultados });
    } catch (e) {
      cont.errores_bd++;
      console.error("❌ tcp_v2 ingesta:", e.message);
      almacen.error("ingesta", e.message);
      res.status(500).json({ error: "error de almacenamiento; nada confirmado" });
    }
  });

  r.post("/pasarela/latido", (req, res) => {
    if (!autorizado(req)) { cont.no_autorizadas++; return res.status(401).json({ error: "no autorizado" }); }
    const b = req.body || {};
    const id = typeof b.pasarela === "string" ? b.pasarela.slice(0, 40) : "desconocida";
    pasarelas[id] = { latido_ms: Date.now(), datos: b };
    res.json({ ok: true, ms: Date.now() });
  });

  r.get("/salud", (req, res) => res.json({
    servicio: "tcp_v2", version: "2.0.0-sprint", arranque_ms: arranque, ahora_ms: Date.now(),
    almacen: almacen ? almacen.tipo : "ninguno",
    persistente: almacen ? (almacen.tipo === "postgres" || process.env.DISCO_PERSISTENTE === "1") : false,
    nota: almacen && almacen.tipo === "sqlite" ? "SQLite en disco local: en Render free se pierde al reiniciar o suspender" : undefined,
    contadores: cont
  }));

  r.get("/estado", async (req, res) => {
    try {
      if (!almacen) return res.json({ nodos: [], pasarelas: estadoPasarelas() });
      const filas = await almacen.consultar(`SELECT m.* FROM mediciones m JOIN (SELECT tren, nodo, MAX(id) AS mid FROM mediciones GROUP BY tren, nodo) u
        ON m.id = u.mid ORDER BY m.tren, m.nodo`);
      const ahora = Date.now();
      res.json({ ahora_ms: ahora, nodos: filas.map(f => ({ ...limpiar(f), antiguedad_s: (ahora - f.guardado_ms) / 1000 })), pasarelas: estadoPasarelas() });
    } catch (e) { almacen.error("estado", e.message); res.status(500).json({ error: e.message }); }
  });

  function estadoPasarelas() {
    const ahora = Date.now();
    return Object.entries(pasarelas).map(([id, p]) => ({
      id, latido_hace_s: (ahora - p.latido_ms) / 1000, en_linea: ahora - p.latido_ms < PASARELA_CADUCA_MS,
      conexiones_tcp: p.datos.conexiones_activas ?? null, ultima_trama_hace_s: p.datos.ultima_trama_ms ? (ahora - p.datos.ultima_trama_ms) / 1000 : null,
      pendientes: p.datos.pendientes ?? null, contadores: p.datos.contadores || null
    }));
  }

  r.get("/mediciones", async (req, res) => {
    try {
      if (!almacen) return res.json([]);
      const lim = Math.min(Math.max(parseInt(req.query.limite, 10) || 100, 1), 5000);
      const cond = [], p = [];
      if (req.query.desde_id) { cond.push("id > ?"); p.push(parseInt(req.query.desde_id, 10) || 0); }
      if (req.query.corrida) { cond.push("corrida = ?"); p.push(String(req.query.corrida)); }
      if (req.query.tren) { cond.push("tren = ?"); p.push(parseInt(req.query.tren, 10)); }
      if (req.query.nodo) { cond.push("nodo = ?"); p.push(parseInt(req.query.nodo, 10)); }
      const asc = req.query.orden === "asc" || !!req.query.desde_id;
      const sql = `SELECT * FROM mediciones ${cond.length ? "WHERE " + cond.join(" AND ") : ""} ORDER BY id ${asc ? "ASC" : "DESC"} LIMIT ${lim}`;
      res.json((await almacen.consultar(sql, p)).map(limpiar));
    } catch (e) { almacen.error("mediciones", e.message); res.status(500).json({ error: e.message }); }
  });

  r.get("/corridas", async (req, res) => {
    try {
      if (!almacen) return res.json([]);
      const f = await almacen.consultar(`SELECT corrida, MIN(tren) AS tren, MIN(nodo) AS nodo, COUNT(*) AS n, MIN(seq) AS seq_min, MAX(seq) AS seq_max,
        SUM(duplicados) AS duplicados, MIN(guardado_ms) AS primero_ms, MAX(guardado_ms) AS ultimo_ms, MAX(simulado) AS simulado, MAX(id) AS ultimo_id
        FROM mediciones GROUP BY corrida ORDER BY MAX(id) DESC LIMIT 50`);
      res.json(f.map(x => {
        const o = {}; for (const k in x) o[k] = typeof x[k] === "bigint" ? Number(x[k]) : (typeof x[k] === "string" && k !== "corrida" ? Number(x[k]) : x[k]);
        o.huecos = o.seq_max - o.seq_min + 1 - o.n; return o;
      }));
    } catch (e) { almacen.error("corridas", e.message); res.status(500).json({ error: e.message }); }
  });

  r.get("/metricas", (req, res) => {
    const ventana = Math.min(parseInt(req.query.ventana_s, 10) || 60, 3600) * 1000;
    const ahora = Date.now();
    const u = ultimasIngestas.filter(x => ahora - x.ms <= ventana);
    const n = u.reduce((a, x) => a + x.n, 0);
    const lat = u.flatMap(x => x.lat).sort((a, b) => a - b);
    const pct = q => lat.length ? lat[Math.min(lat.length - 1, Math.floor(q * lat.length))] : null;
    const dur = u.map(x => x.dur_ms).sort((a, b) => a - b);
    res.json({ ventana_s: ventana / 1000, lotes: u.length, registros: n, registros_por_s: n / (ventana / 1000),
      rx_pasarela_a_guardado_ms: { mediana: pct(0.5), p95: pct(0.95), max: lat.length ? lat[lat.length - 1] : null },
      duracion_peticion_ms: { mediana: dur.length ? dur[Math.floor(dur.length / 2)] : null, max: dur.length ? dur[dur.length - 1] : null },
      contadores: cont });
  });

  app.use("/api/v2", r);
  console.log(`📥 tcp_v2 montado: almacenamiento=${almacen ? almacen.tipo : "NINGUNO"}`);
  return { almacen, cont };
}

function limpiar(f) {
  const o = {};
  for (const k in f) o[k] = typeof f[k] === "bigint" ? Number(f[k]) : f[k];
  delete o.trama;
  o.simulado = !!o.simulado; o.crc_ok = !!o.crc_ok;
  return o;
}

module.exports = { montar };
