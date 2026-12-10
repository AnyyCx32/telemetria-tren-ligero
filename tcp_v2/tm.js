// Validación de la trama TM/V1 (180 B) en el servidor.
// Es un puerto a JavaScript de revisar_trama() del receptor V1.2 (receptor_pico_tcp.py) y de
// plataforma/pasarela/tm_protocolo.py. Render vuelve a validar la trama cruda: no confía en la
// interpretación de la pasarela.
"use strict";
const zlib = require("zlib");

const MENSAJE_BYTES = 180;
const CLAVES = ["la", "lo", "v", "h", "g", "vi", "s", "tr", "nd", "i", "n", "r"];
const PATRON_CORRIDA = /^[A-Z0-9]{8}$/;

function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;   // Node >= 20.15 / 22.2
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let b = 0; b < 8; b++) c = (c >>> 1) ^ ((c & 1) ? 0xEDB88320 : 0);
  }
  return (~c) >>> 0;
}

const esDigitos = s => /^[0-9]+$/.test(s);

// Devuelve { ok:true, datos } o { ok:false, motivo }. datos.crc_ok indica el CRC.
function revisarTrama(texto) {
  if (typeof texto !== "string") return { ok: false, motivo: "trama no es texto" };
  const b = Buffer.from(texto, "latin1");
  if (b.length !== MENSAJE_BYTES || texto.slice(0, 3) !== "TM," || texto[9] !== "," || texto[23] !== "," ||
      texto[170] !== "," || texto[179] !== "\n") return { ok: false, motivo: "delimitadores o longitud" };
  if (!esDigitos(texto.slice(3, 9)) || !esDigitos(texto.slice(10, 23))) return { ok: false, motivo: "numeros" };
  const corrida = texto.slice(24, 32);
  if (!PATRON_CORRIDA.test(corrida)) return { ok: false, motivo: "corrida" };
  const seq = parseInt(texto.slice(3, 9), 10);
  if (seq < 1) return { ok: false, motivo: "secuencia" };
  const marca = parseInt(texto.slice(10, 23), 10);
  const crcTxt = texto.slice(171, 179);
  if (!/^[0-9A-Fa-f]{8}$/.test(crcTxt)) return { ok: false, motivo: "campos invalidos" };
  const crcRx = parseInt(crcTxt, 16) >>> 0;
  const payload = texto.slice(32, 170).replace(/ +$/, "");
  if (!payload || /[^\x20-\x7E]/.test(payload)) return { ok: false, motivo: "payload no ASCII imprimible" };
  const crcOk = crc32(b.subarray(0, 171)) === crcRx;
  const kv = {};
  for (const term of payload.split(";")) {
    const p = term.indexOf("=");
    if (p < 0) return { ok: false, motivo: "campo sin igual" };
    const k = term.slice(0, p), v = term.slice(p + 1);
    if (!k || !v || Object.prototype.hasOwnProperty.call(kv, k)) return { ok: false, motivo: "campo duplicado/vacio" };
    kv[k] = v.trim();
  }
  const claves = Object.keys(kv);
  const exacto = CLAVES.every(k => k in kv) && (claves.length === 12 || (claves.length === 13 && "pe" in kv));
  if (!exacto) return { ok: false, motivo: "campos incompletos" };
  const num = s => (s !== "" && Number.isFinite(Number(s))) ? Number(s) : NaN;
  const ent = s => /^[+-]?\d+$/.test(s) ? parseInt(s, 10) : NaN;
  let lat = null, lon = null;
  if (kv.la === "NA" || kv.lo === "NA") {
    if (!(kv.la === "NA" && kv.lo === "NA" && kv.s === "0")) return { ok: false, motivo: "NA solo permitido con s=0" };
  } else {
    lat = num(kv.la); lon = num(kv.lo);
    if (Number.isNaN(lat) || Number.isNaN(lon)) return { ok: false, motivo: "campos numericos" };
    if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) return { ok: false, motivo: "coordenadas fuera de rango" };
  }
  const f = {};
  for (const k of ["v", "h", "g", "vi"]) { f[k] = num(kv[k]); if (Number.isNaN(f[k])) return { ok: false, motivo: "campos numericos" }; }
  for (const k of ["s", "tr", "nd", "i", "n", "r"]) { f[k] = ent(kv[k]); if (Number.isNaN(f[k])) return { ok: false, motivo: "campos numericos" }; }
  let pe = null;
  if ("pe" in kv) { pe = num(kv.pe); if (Number.isNaN(pe)) return { ok: false, motivo: "campos numericos" }; }
  return {
    ok: true,
    datos: {
      corrida, seq, uptime_ms: marca, crc_ok: crcOk, payload,
      lat, lon, vel_kmh: f.v, rumbo_deg: f.h, edad_gnss_s: f.g, vibracion_g: f.vi,
      fuente: f.s, tren: f.tr, nodo: f.nd, imu: f.i, norte: f.n, rtk: f.r, pe,
      // Convención del sprint: las corridas del simulador empiezan con 'S'. El firmware M1 usa 'T'.
      simulado: corrida[0] === "S"
    }
  };
}

module.exports = { revisarTrama, crc32, MENSAJE_BYTES };
