const net    = require('net');
const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const mqtt   = require('mqtt');

// ══════════════════════════════════════════════════════════
//  Konfiguration — alles über Umgebungsvariablen (.env)
// ══════════════════════════════════════════════════════════
const DEVICE_CODE   = process.env.DEVICE_CODE   || '';            // z.B. AABBCCDDEEFF (MAC des Moduls ohne :)
const PRODUCT_KEY   = process.env.PRODUCT_KEY   || '';            // aus der Registrierung
const DEVICE_SECRET = process.env.DEVICE_SECRET || '';            // aus queryiotdevice-Response
const NAS_IP        = process.env.HOST_IP       || '127.0.0.1';   // nur für Logausgabe
const MQTT_HOST     = process.env.MQTT_HOST     || '127.0.0.1';   // Mosquitto
const PORT_CLOUD    = parseInt(process.env.PORT_CLOUD || '84', 10);
const PORT_MQTT     = parseInt(process.env.PORT_MQTT  || '1883', 10);
const PORT_API      = parseInt(process.env.PORT_API   || '3000', 10);

if (!DEVICE_CODE || !PRODUCT_KEY) {
  console.error('FEHLER: DEVICE_CODE und PRODUCT_KEY müssen gesetzt sein (.env). Siehe README.');
}

const TOPIC_STATUS = `/${PRODUCT_KEY}/${DEVICE_CODE}/user/update`;  // Gerät → Broker
const TOPIC_CMD    = `/${PRODUCT_KEY}/${DEVICE_CODE}/user/get`;     // Broker → Gerät

// ── Modbus-Mapping ──────────────────────────────────────────────────
//  Das Wort bei dataStart+2 ist ein BLOCK-MARKER. Es gilt durchgehend:
//      Basis-Adresse = Marker + 8   →   Modbus-Adresse = Basis + Register-Index
//  Marker 03e9(1001)→Basis 1009 (Steuerung+Parameter, Adr 1011–1091)
//         0443(1091)→Basis 1099 (Abtau/EEV/R-Sollwerte, Adr 1101–1161)
//         07d1(2001)→Basis 2009 (Live-Status+Sensoren, Adr 2011–2084)
const MARKER_OFFSET = 8;
const ADDR_POWER = 1011, ADDR_MODE = 1012, ADDR_SET = 1013, ADDR_INLET = 1016;
const ADDR_R01 = 1135, ADDR_R02 = 1136, ADDR_R03 = 1137;        // Soll Kühl/Heiz/Auto (0443)
const ADDR_ST_POWER = 2011, ADDR_ST_MODE = 2012;                // Live-Status (07d1)
const ADDR_T01 = 2045, ADDR_T02 = 2046, ADDR_T03 = 2047, ADDR_T04 = 2048, ADDR_T05 = 2049, ADDR_T06 = 2050;

// ══════════════════════════════════════════════════════════
//  Logger
// ══════════════════════════════════════════════════════════
function log(m, msg) {
  console.log(`[${new Date().toISOString().substring(11, 23)}][${m.padEnd(6)}] ${msg}`);
}

// ══════════════════════════════════════════════════════════
//  Adress-Tabelle aus der OEM-Spec
// ══════════════════════════════════════════════════════════
let ADDR = {};
try {
  ADDR = JSON.parse(fs.readFileSync(path.join(__dirname, 'aquatemp_addrmap.json'), 'utf8'));
  log('SYS', `Adress-Tabelle geladen: ${Object.keys(ADDR).length} Register`);
} catch (e) {
  log('SYS', 'WARN: aquatemp_addrmap.json fehlt — nur Rohwerte verfügbar');
}

// Encoding-Skalierung laut Spec "Data types"
function scale(typ, s, u) {
  switch (typ) {
    case 'TEMP1': return u === 65535 ? null : Math.round(s) / 10;  // °C, signed, /10, 65535=Fehler
    case 'DIGI1': return u;
    case 'DIGI2': return u * 10;
    case 'DIGI3': return u * 100;
    case 'DIGI4': return u * 5;
    case 'DIGI5': return Math.round(u) / 10;                       // A / bar
    case 'DIGI6': return u / 1000;
    default:      return u;
  }
}

// ══════════════════════════════════════════════════════════
//  CRC16/Modbus (poly 0xA001, init 0xFFFF), little-endian angehängt
// ══════════════════════════════════════════════════════════
function crc16modbus(buf, len) {
  let c = 0xFFFF;
  const n = len === undefined ? buf.length : len;
  for (let i = 0; i < n; i++) {
    c ^= buf[i];
    for (let b = 0; b < 8; b++) c = (c & 1) ? (c >> 1) ^ 0xA001 : c >> 1;
  }
  return c & 0xFFFF;
}
function applyCRC(buf) {
  const crc = crc16modbus(buf, buf.length - 2);
  buf[buf.length - 2] = crc & 0xFF;
  buf[buf.length - 1] = (crc >> 8) & 0xFF;
  return buf;
}

// ══════════════════════════════════════════════════════════
//  Decoder (generisch, block-agnostisch)
// ══════════════════════════════════════════════════════════
function locate(buf) {
  const wf = buf.indexOf(Buffer.from('WF'));
  if (wf < 0) return null;
  let me = wf; while (me < buf.length && buf[me] !== 0x00) me++;
  return { model: buf.slice(wf, me).toString('ascii'), dataStart: me + 4 };
}
function decodeBlock(buf, ds) {
  const marker = buf.readUInt16BE(ds + 2);
  const base   = marker + MARKER_OFFSET;
  const byAddr = {}, byCode = {};
  const n = Math.floor((buf.length - ds) / 2);
  for (let k = 0; k < n; k++) {
    const off = ds + k * 2, addr = base + k, meta = ADDR[addr];
    if (!meta) continue;
    const [code, , typ] = meta;
    const val = scale(typ, buf.readInt16BE(off), buf.readUInt16BE(off));
    byAddr[addr] = val;
    if (code) byCode[code] = val;
  }
  return { marker, base, byAddr, byCode };
}

// ══════════════════════════════════════════════════════════
//  State + Templates
// ══════════════════════════════════════════════════════════
const MODE_LABELS = { 0: 'Kühlen', 1: 'Heizen', 2: 'Auto' };
let state = {
  connected: false, last_update: null,
  power: null, mode: null, mode_label: null,
  temp_set: null, temp_inlet: null,
  temp_suction: null, temp_outlet: null, temp_coil: null, temp_ambient: null, temp_exhaust: null,
  compressor_freq: null, compressor_current: null, eev_steps: null,
  setpoints: null, model: null, params: null, sensors: null, dparams: null,
  blocks: {}, raw: {}
};
const templates = {};      // base → Buffer (Steuer-Template)
const templateSrc = {};    // base → 'live' | 'seed'

// ── Seeds (optional) aus seeds.json: ermöglicht Steuerung direkt nach
//    Start, bevor das Gerät die selten gesendeten 03e9/0443-Blöcke schickt.
//    GERÄTESPEZIFISCH! Eigene Frames mit analyze.js aufzeichnen. ──
function frameForBlock(header23Hex, markerHex, dataHex) {
  const hdr = header23Hex.slice(0, 4) + markerHex + header23Hex.slice(8);
  return applyCRC(Buffer.from(hdr + dataHex, 'hex'));
}
try {
  const seedFile = path.join(__dirname, 'seeds.json');
  if (fs.existsSync(seedFile)) {
    const s = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
    for (const [base, [mk, hex]] of Object.entries(s.seeds || {})) {
      templates[base] = frameForBlock(s.header23_hex, mk, hex);
      templateSrc[base] = 'seed';
    }
    log('SYS', `Seeds geladen: ${Object.keys(s.seeds || {}).join(', ') || 'keine'}`);
  } else {
    log('SYS', 'Keine seeds.json — Steuer-Templates kommen aus Live-Paketen (siehe README)');
  }
} catch (e) { log('SYS', 'WARN seeds.json: ' + e.message); }

function recomputeSetpoint() {
  if (!state.setpoints) return;
  const m = state.mode;
  const pick = m === 0 ? state.setpoints.cooling : m === 2 ? state.setpoints.auto : state.setpoints.heating;
  if (pick != null) state.temp_set = pick;
}

function onPayload(buf) {
  const loc = locate(buf);
  if (!loc) { log('MQTT', `kein WF-Header [${buf.length}b]`); return; }
  const ds = loc.dataStart;
  const dec = decodeBlock(buf, ds);
  const mk = dec.marker.toString(16).padStart(4, '0');

  state.connected = true;
  state.last_update = new Date().toISOString();
  state.model = loc.model;
  state.blocks[mk] = { base: dec.base, last: state.last_update };
  state.raw[mk] = buf.slice(ds).toString('hex');
  templates[dec.base] = Buffer.from(buf);
  templateSrc[dec.base] = 'live';

  const A = dec.byAddr;
  const touched = [];

  if (dec.base === 1009) {               // Steuerung + Parameter
    state.power = A[ADDR_POWER] === 1;
    state.mode = A[ADDR_MODE];
    state.temp_inlet = A[ADDR_INLET] ?? state.temp_inlet;
    state.params = dec.byCode;
    if (A[ADDR_SET]) state.temp_set = A[ADDR_SET];
    touched.push(`Power=${state.power} Mode=${state.mode}`);
  }
  if (dec.base === 1099) {               // Soll-/Abtau-/EEV-Parameter
    state.setpoints = { cooling: dec.byCode.R01, heating: dec.byCode.R02, auto: dec.byCode.R03 };
    state.dparams = dec.byCode;
    recomputeSetpoint();
    touched.push(`Soll(R02)=${state.setpoints.heating}°C`);
  }
  if (dec.base === 2009) {               // Live-Sensoren + Status
    state.temp_suction = A[ADDR_T01] ?? state.temp_suction;
    state.temp_inlet   = A[ADDR_T02] ?? state.temp_inlet;
    state.temp_outlet  = A[ADDR_T03] ?? state.temp_outlet;
    state.temp_coil    = A[ADDR_T04] ?? state.temp_coil;
    state.temp_ambient = A[ADDR_T05] ?? state.temp_ambient;
    state.temp_exhaust = A[ADDR_T06] ?? state.temp_exhaust;
    state.compressor_freq    = dec.byCode.O07 ?? state.compressor_freq;
    state.compressor_current = dec.byCode.O08 ?? state.compressor_current;
    state.eev_steps          = dec.byCode.O06 ?? state.eev_steps;
    state.sensors = dec.byCode;
    if (A[ADDR_ST_POWER] !== undefined) state.power = A[ADDR_ST_POWER] === 1;
    if (A[ADDR_ST_MODE]  !== undefined) state.mode  = A[ADDR_ST_MODE];
    recomputeSetpoint();
    touched.push(`Außen=${state.temp_ambient}°C Coil=${state.temp_coil}°C`);
  }

  state.mode_label = MODE_LABELS[state.mode] ?? (state.mode != null ? `Mode ${state.mode}` : null);
  log('DATA', `Block ${mk} (base ${dec.base}) → ${touched.join(' | ') || 'Parameter/Diagnose'}`);
}

// ══════════════════════════════════════════════════════════
//  Steuerung — binärer Register-Write (Replay mit neuer CRC)
// ══════════════════════════════════════════════════════════
const CONTROL = {
  set_temp: { base: 1099, addrs: [ADDR_R01, ADDR_R02, ADDR_R03], enc: 'temp' },
  power:    { base: 1009, addrs: [ADDR_POWER], enc: 'int' },
  mode:     { base: 1009, addrs: [ADDR_MODE],  enc: 'int' }
};
function buildRegisterWrite(code, value) {
  const ctl = CONTROL[code] || CONTROL[String(code).toLowerCase()];
  if (!ctl) return { error: `unbekannter code "${code}" (erlaubt: set_temp, power, mode)` };
  const tpl = templates[ctl.base];
  if (!tpl) {
    const mk = (ctl.base - MARKER_OFFSET).toString(16);
    return { error: `kein Template für Block ${mk} (base ${ctl.base}) — Gerät hat ihn noch nicht gesendet. Seeds in seeds.json hinterlegen oder Block am Gerät auslösen.` };
  }
  const loc = locate(tpl);
  if (!loc) return { error: 'Template ohne WF-Header' };
  const out = Buffer.from(tpl);
  const raw = ctl.enc === 'temp' ? Math.round(parseFloat(value) * 10) : parseInt(value, 10);
  const written = [];
  for (const addr of ctl.addrs) {
    const off = loc.dataStart + (addr - ctl.base) * 2;
    if (off < 0 || off + 1 >= out.length) continue;
    out.writeInt16BE(raw, off); written.push(addr);
  }
  if (!written.length) return { error: 'keine Zieladresse im Template' };
  applyCRC(out);  // CRC16/Modbus neu berechnen — sonst verwirft die Pumpe den Frame!
  return { buf: out, addrs: written, raw, src: templateSrc[ctl.base] || '?' };
}
function sendControl(code, value, cb) {
  if (!mqttClient?.connected) return cb({ error: 'MQTT nicht verbunden' });
  const w = buildRegisterWrite(code, value);
  if (w.error) return cb(w);
  mqttClient.publish(TOPIC_CMD, w.buf, { qos: 0 }, err => {
    if (err) return cb({ error: err.message });
    log('CMD', `Write addr=[${w.addrs}] raw=${w.raw} src=${w.src} → user/get`);
    cb({ ok: true, code, value, addrs: w.addrs, raw: w.raw, template: w.src, method: 'binary-register-write' });
  });
}

// ══════════════════════════════════════════════════════════
//  1. HTTP Cloud-Server (Port 84) — simuliert cloud.linked-go.com
// ══════════════════════════════════════════════════════════
http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    log('CLOUD', `${req.method} ${req.url}`);
    if (req.url.includes('queryiotdevice')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error_code: '0', error_msg: 'Success', error_msg_code: '',
        object_result: [{ device_code: DEVICE_CODE, product_key: PRODUCT_KEY, device_secret: DEVICE_SECRET }],
        is_reuslt_suc: true
      }));
      log('CLOUD', '→ Credentials gesendet');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error_code: '0', error_msg: 'Success', is_reuslt_suc: true }));
  });
}).listen(PORT_CLOUD, '0.0.0.0', () => log('CLOUD', `HTTP-Server auf Port ${PORT_CLOUD}`));

// ══════════════════════════════════════════════════════════
//  2. MQTT-Client → Mosquitto
// ══════════════════════════════════════════════════════════
let mqttClient = null;
function connectMqtt() {
  mqttClient = mqtt.connect(`mqtt://${MQTT_HOST}:${PORT_MQTT}`, { clientId: 'aquatemp-bridge', clean: true, reconnectPeriod: 5000 });
  mqttClient.on('connect', () => { log('MQTT', 'verbunden'); mqttClient.subscribe(TOPIC_STATUS, e => { if (!e) log('MQTT', `abonniert ${TOPIC_STATUS}`); }); });
  mqttClient.on('message', (t, p) => { if (t === TOPIC_STATUS) onPayload(Buffer.from(p)); });
  mqttClient.on('error', e => log('MQTT', 'Fehler: ' + e.message));
  mqttClient.on('offline', () => { state.connected = false; });
}

// ══════════════════════════════════════════════════════════
//  3. REST-API + Dashboard (Port 3000)
// ══════════════════════════════════════════════════════════
http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && ['/', '/dashboard', '/dashboard.html'].includes(url.pathname)) {
    fs.readFile(path.join(__dirname, 'aquatemp-dashboard.html'), (e, html) => {
      if (e) { res.writeHead(404); res.end('Dashboard nicht gefunden'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html);
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(state, null, 2)); return;
  }
  if (req.method === 'GET' && url.pathname === '/registers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ params: state.params, sensors: state.sensors, dparams: state.dparams, blocks: state.blocks, raw: state.raw }, null, 2));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/control') {
    let body = ''; req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const { code, value } = JSON.parse(body);
        sendControl(code, value, r => { res.writeHead(r.ok ? 200 : 503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r)); });
      } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); }
    });
    return;
  }
  res.writeHead(404); res.end('Not found');
}).listen(PORT_API, '0.0.0.0', () => log('API', `REST-API + Dashboard auf Port ${PORT_API}`));

// ══════════════════════════════════════════════════════════
log('SYS', '══════════════════════════════════════');
log('SYS', 'AquaTemp Local — Modbus-Register-Decoder');
log('SYS', `Gerät: ${DEVICE_CODE || '(nicht gesetzt!)'} / ${PRODUCT_KEY || '(nicht gesetzt!)'}`);
log('SYS', `Cloud:${PORT_CLOUD}  MQTT:${MQTT_HOST}:${PORT_MQTT}  API:${PORT_API}`);
log('SYS', '══════════════════════════════════════');
connectMqtt();
