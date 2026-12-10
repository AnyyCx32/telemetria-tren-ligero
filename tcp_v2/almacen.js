// Almacenamiento de mediciones TM/V1.
//  * DATABASE_URL (postgres://...)  -> PostgreSQL con el paquete `pg` (persistente; recomendado en Render).
//  * en otro caso                   -> SQLite integrado en Node (`node:sqlite`) en DATA_DIR/telemetria_tcp.db.
//    En el plan free de Render el disco es EFÍMERO: el archivo se pierde al reiniciar, desplegar o suspender.
//  * si node:sqlite no existe       -> memoria (último recurso; se informa en /api/v2/salud).
// Unicidad: (corrida, seq). Un duplicado no crea otra fila: incrementa `duplicados`.
"use strict";
const fs = require("fs");
const path = require("path");

const COLS = ["corrida", "seq", "uptime_ms", "lat", "lon", "vel_kmh", "rumbo_deg", "edad_gnss_s", "vibracion_g", "fuente",
  "tren", "nodo", "imu", "norte", "rtk", "pe", "crc_ok", "simulado", "trama", "pasarela", "conexion", "rx_pasarela_ms", "guardado_ms"];

function filaDe(d, meta, ahora) {
  return [d.corrida, d.seq, d.uptime_ms, d.lat, d.lon, d.vel_kmh, d.rumbo_deg, d.edad_gnss_s, d.vibracion_g, d.fuente,
    d.tren, d.nodo, d.imu, d.norte, d.rtk, d.pe, d.crc_ok ? 1 : 0, d.simulado ? 1 : 0, d.trama, meta.pasarela || null,
    Number.isInteger(meta.conexion) ? meta.conexion : null, Number.isFinite(meta.rx_ms) ? Math.round(meta.rx_ms) : null, ahora];
}

// ---------------------------------------------------------------- SQLite
class AlmacenSqlite {
  constructor(ruta) {
    const { DatabaseSync } = require("node:sqlite");
    fs.mkdirSync(path.dirname(ruta), { recursive: true });
    this.tipo = "sqlite";
    this.ruta = ruta;
    this.db = new DatabaseSync(ruta);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS mediciones (
      id INTEGER PRIMARY KEY AUTOINCREMENT, corrida TEXT NOT NULL, seq INTEGER NOT NULL, uptime_ms INTEGER,
      lat REAL, lon REAL, vel_kmh REAL, rumbo_deg REAL, edad_gnss_s REAL, vibracion_g REAL, fuente INTEGER,
      tren INTEGER, nodo INTEGER, imu INTEGER, norte INTEGER, rtk INTEGER, pe REAL, crc_ok INTEGER, simulado INTEGER,
      trama TEXT, pasarela TEXT, conexion INTEGER, rx_pasarela_ms INTEGER, guardado_ms INTEGER,
      duplicados INTEGER NOT NULL DEFAULT 0, UNIQUE(corrida, seq));
      CREATE INDEX IF NOT EXISTS ix_med_nodo ON mediciones(tren, nodo, id);
      CREATE TABLE IF NOT EXISTS errores (id INTEGER PRIMARY KEY AUTOINCREMENT, ms INTEGER, origen TEXT, detalle TEXT);`);
    this.stIns = this.db.prepare(`INSERT OR IGNORE INTO mediciones (${COLS.join(",")}) VALUES (${COLS.map(() => "?").join(",")})`);
    this.stDup = this.db.prepare("UPDATE mediciones SET duplicados = duplicados + 1 WHERE corrida = ? AND seq = ?");
    this.stId = this.db.prepare("SELECT id FROM mediciones WHERE corrida = ? AND seq = ?");
  }
  async insertarLote(items, meta) {
    const ahora = Date.now();
    const res = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const d of items) {
        const r = this.stIns.run(...filaDe(d, { ...meta, ...d._meta }, ahora));
        if (r.changes === 1) res.push({ corrida: d.corrida, seq: d.seq, estado: "guardado", id: Number(r.lastInsertRowid) });
        else { this.stDup.run(d.corrida, d.seq); res.push({ corrida: d.corrida, seq: d.seq, estado: "duplicado", id: Number(this.stId.get(d.corrida, d.seq).id) }); }
      }
      this.db.exec("COMMIT");   // synchronous=FULL: la confirmación sale después de que el commit llegó al disco
    } catch (e) { try { this.db.exec("ROLLBACK"); } catch (_) {} throw e; }
    return { resultados: res, guardado_ms: Date.now() };
  }
  async consultar(sql, params = []) { return this.db.prepare(sql).all(...params); }
  async error(origen, detalle) {
    try { this.db.prepare("INSERT INTO errores (ms, origen, detalle) VALUES (?,?,?)").run(Date.now(), origen, String(detalle).slice(0, 500)); } catch (_) {}
  }
}

// ---------------------------------------------------------------- PostgreSQL
class AlmacenPg {
  constructor(url) {
    const { Pool } = require("pg");
    this.tipo = "postgres";
    this.pool = new Pool({ connectionString: url, ssl: /sslmode=disable/.test(url) ? false : { rejectUnauthorized: false }, max: 4 });
    this.listo = this.pool.query(`CREATE TABLE IF NOT EXISTS mediciones (
      id BIGSERIAL PRIMARY KEY, corrida TEXT NOT NULL, seq INTEGER NOT NULL, uptime_ms BIGINT,
      lat DOUBLE PRECISION, lon DOUBLE PRECISION, vel_kmh REAL, rumbo_deg REAL, edad_gnss_s REAL, vibracion_g REAL, fuente INTEGER,
      tren INTEGER, nodo INTEGER, imu INTEGER, norte INTEGER, rtk INTEGER, pe REAL, crc_ok INTEGER, simulado INTEGER,
      trama TEXT, pasarela TEXT, conexion INTEGER, rx_pasarela_ms BIGINT, guardado_ms BIGINT,
      duplicados INTEGER NOT NULL DEFAULT 0, UNIQUE(corrida, seq));
      CREATE INDEX IF NOT EXISTS ix_med_nodo ON mediciones(tren, nodo, id);
      CREATE TABLE IF NOT EXISTS errores (id BIGSERIAL PRIMARY KEY, ms BIGINT, origen TEXT, detalle TEXT);`);
  }
  async insertarLote(items, meta) {
    await this.listo;
    const ahora = Date.now();
    const c = await this.pool.connect();
    const res = [];
    try {
      await c.query("BEGIN");
      for (const d of items) {
        const v = filaDe(d, { ...meta, ...d._meta }, ahora);
        const r = await c.query(`INSERT INTO mediciones (${COLS.join(",")}) VALUES (${COLS.map((_, i) => "$" + (i + 1)).join(",")})
                                 ON CONFLICT (corrida, seq) DO NOTHING RETURNING id`, v);
        if (r.rowCount === 1) res.push({ corrida: d.corrida, seq: d.seq, estado: "guardado", id: Number(r.rows[0].id) });
        else {
          const u = await c.query("UPDATE mediciones SET duplicados = duplicados + 1 WHERE corrida = $1 AND seq = $2 RETURNING id", [d.corrida, d.seq]);
          res.push({ corrida: d.corrida, seq: d.seq, estado: "duplicado", id: Number(u.rows[0].id) });
        }
      }
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
    return { resultados: res, guardado_ms: Date.now() };
  }
  async consultar(sql, params = []) {
    await this.listo;
    let i = 0;
    const r = await this.pool.query(sql.replace(/\?/g, () => "$" + (++i)), params);
    return r.rows.map(o => { for (const k in o) if (typeof o[k] === "string" && /^(id|uptime_ms|rx_pasarela_ms|guardado_ms|n|ultimo_id)$/.test(k)) o[k] = Number(o[k]); return o; });
  }
  async error(origen, detalle) { try { await this.pool.query("INSERT INTO errores (ms, origen, detalle) VALUES ($1,$2,$3)", [Date.now(), origen, String(detalle).slice(0, 500)]); } catch (_) {} }
}

function crearAlmacen() {
  if (process.env.DATABASE_URL) {
    try { return new AlmacenPg(process.env.DATABASE_URL); }
    catch (e) { console.error("⚠️ tcp_v2: DATABASE_URL definido pero el paquete pg no carga:", e.message); }
  }
  const dir = process.env.DATA_DIR || path.join(__dirname, "..", "data");
  try { return new AlmacenSqlite(path.join(dir, "telemetria_tcp.db")); }
  catch (e) {
    console.error("⚠️ tcp_v2: node:sqlite no disponible; las mediciones SOLO quedan en memoria:", e.message);
    return null;
  }
}

module.exports = { crearAlmacen };
