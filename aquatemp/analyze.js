#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════
//  analyze.js — Typ-B-Paket (0443) mitschneiden & TYPEB_BASE kalibrieren
// ════════════════════════════════════════════════════════════════════
//
//  Zweck: Die Live-Sensoren (T01–T05, Verdichter) liegen im Typ-B-Paket
//  (Pakettyp 0443) im Adressbereich 2011–2084. Die Basis-Adresse des
//  Payloads ist aber noch unbekannt. Dieses Script bestimmt sie automatisch.
//
//  KALIBRIER-IDEE (Anker):
//    Typ A (03e9) liefert die Eingangstemperatur an Adresse 1016.
//    Typ B (0443) enthält dieselbe Größe als T02 an Adresse 2046.
//    → Suche im Typ-B-Array das Wort, das (≈) der Eingangstemperatur
//      aus Typ A entspricht. Dessen Index k ergibt:  BASE_B = 2046 - k.
//    Danach werden T01..T06 ringsum auf Plausibilität geprüft.
//
//  Aufruf:
//    node analyze.js                 # Mosquitto 127.0.0.1:1883
//    MQTT_HOST=192.168.1.10 node analyze.js
//
//  Sobald eine Basis gefunden ist: in server.js / docker-compose
//      environment: [ "TYPEB_BASE=<wert>" ]   setzen.
// ════════════════════════════════════════════════════════════════════

const fs   = require('fs');
const path = require('path');
const mqtt = require('mqtt');

const MQTT_HOST   = process.env.MQTT_HOST || '127.0.0.1';
const MQTT_PORT   = process.env.MQTT_PORT || 1883;
const PRODUCT_KEY = process.env.PRODUCT_KEY || '';
const DEVICE_NAME = process.env.DEVICE_CODE || '';
const TOPIC       = `/${PRODUCT_KEY}/${DEVICE_NAME}/user/update`;

const BASE_A      = 1009;
const ADDR_INLET  = 1016;  // Typ A: Eingangstemperatur
const ADDR_T02    = 2046;  // Typ B: T02 (= Eingangstemperatur)
const SENSOR_ADDR = { 2045:'T01 Saug', 2046:'T02 Eingang', 2047:'T03 Auslauf',
                      2048:'T04 Coil', 2049:'T05 Außen', 2050:'T06 Abgas' };

// Adress-Tabelle (für hübsche Ausgabe, optional)
let ADDR = {};
try { ADDR = JSON.parse(fs.readFileSync(path.join(__dirname, 'aquatemp_addrmap.json'), 'utf8')); } catch (e) {}

function locate(buf) {
  const wf = buf.indexOf(Buffer.from('WF'));
  if (wf < 0) return null;
  let me = wf; while (me < buf.length && buf[me] !== 0x00) me++;
  return { model: buf.slice(wf, me).toString('ascii'), dataStart: me + 4 };
}
function ptype(buf, ds) { return buf.readUInt16BE(ds + 2).toString(16).padStart(4, '0'); }
function words(buf, ds) {
  const w = [];
  for (let o = ds; o + 1 < buf.length; o += 2) w.push(buf.readInt16BE(o));
  return w;
}
const plausTemp = v => v > -30 && v < 97;

let lastInletRaw = null;   // Eingangstemperatur*10 aus letztem Typ-A-Paket
let calibrated   = null;   // gefundene BASE_B

function onTypeA(buf, loc) {
  const off = loc.dataStart + (ADDR_INLET - BASE_A) * 2;
  if (off + 1 < buf.length) {
    lastInletRaw = buf.readInt16BE(off);
    console.log(`\n[A] Eingangstemperatur = ${lastInletRaw / 10} °C (Anker für Kalibrierung)`);
  }
}

function onTypeB(buf, loc) {
  const ds = loc.dataStart;
  const w  = words(buf, ds);
  console.log(`\n${'═'.repeat(64)}`);
  console.log(`[B] 0443-Paket empfangen — ${w.length} Register, ${buf.length} Bytes`);
  console.log(`    raw: ${buf.slice(ds).toString('hex')}`);

  // ── Kalibrierung ──────────────────────────────────────────────
  if (lastInletRaw === null) {
    console.log('    ⚠ Noch kein Typ-A-Eingangswert als Anker — warte auf ein 03e9-Paket.');
    dumpWindow(w);
    return;
  }

  // Kandidaten: Indizes, deren Wert ≈ Eingangstemperatur (±0.3°C)
  const cands = [];
  for (let k = 0; k < w.length; k++) {
    if (Math.abs(w[k] - lastInletRaw) <= 3) {
      const base = ADDR_T02 - k;                    // addr(k)=base+k, addr(T02)=2046
      const win = [2045, 2046, 2047, 2048, 2049, 2050].map(a => {
        const idx = a - base; return (idx >= 0 && idx < w.length) ? w[idx] / 10 : null;
      });
      const ok = win.filter(v => v !== null).every(plausTemp);
      cands.push({ k, base, win, ok });
    }
  }

  const good = cands.filter(c => c.ok);
  if (good.length === 1) {
    calibrated = good[0].base;
    console.log(`    ✅ KALIBRIERT:  TYPEB_BASE = ${calibrated}`);
    dumpSensors(w, calibrated);
    console.log(`\n    → In docker-compose.yml unter aquatemp eintragen:`);
    console.log(`        environment:\n          - TYPEB_BASE=${calibrated}`);
  } else if (good.length > 1) {
    console.log(`    ⚠ Mehrere plausible Basen — bitte anhand der Sensorwerte wählen:`);
    good.forEach(c => { console.log(`      BASE=${c.base}:`); dumpSensors(w, c.base, '        '); });
  } else {
    console.log(`    ⚠ Keine eindeutige Basis gefunden (Anker=${lastInletRaw/10}°C).`);
    console.log(`      Kandidaten: ${cands.map(c=>`k=${c.k}→base=${c.base}`).join(', ') || 'keine'}`);
    dumpWindow(w);
  }
}

function dumpSensors(w, base, pre = '    ') {
  Object.entries(SENSOR_ADDR).forEach(([a, name]) => {
    const idx = (+a) - base;
    if (idx >= 0 && idx < w.length) console.log(`${pre}${name.padEnd(12)} (Adr ${a}) = ${(w[idx]/10).toFixed(1)} °C`);
  });
  [['O07 Freq',2021,1],['O08 Strom',2022,0.1]].forEach(([c,a,sc])=>{
    const idx=a-base; if(idx>=0&&idx<w.length) console.log(`${pre}${c.padEnd(12)} (Adr ${a}) = ${(w[idx]*sc).toFixed(1)}`);
  });
}

function dumpWindow(w) {
  console.log('    Register-Dump (Index : int16 : /10):');
  w.forEach((v, k) => {
    if (k >= 60) return;
    const flag = plausTemp(v / 10) ? '  temp?' : '';
    console.log(`      [${String(k).padStart(2)}] ${String(v).padStart(6)}  ${(v/10).toFixed(1).padStart(7)}${flag}`);
  });
}

// ── MQTT ──────────────────────────────────────────────────────────────
const client = mqtt.connect(`mqtt://${MQTT_HOST}:${MQTT_PORT}`, { clientId: 'aquatemp-typeb-sniffer', clean: true });

client.on('connect', () => {
  console.log(`✅ Verbunden mit Mosquitto ${MQTT_HOST}:${MQTT_PORT}`);
  console.log(`📡 Lausche auf ${TOPIC}`);
  console.log('   Warte auf ein 03e9- (Anker) und ein 0443-Paket (Sensoren)...');
  client.subscribe(TOPIC);
});

const seenTypes = {};
client.on('message', (topic, payload) => {
  const buf = Buffer.from(payload);
  const loc = locate(buf);
  if (!loc) return;
  const ds = loc.dataStart;
  const pt = ptype(buf, ds);

  if (pt === '03e9') { onTypeA(buf, loc); return; }
  if (pt === '0443') { onTypeB(buf, loc); return; }

  // ── Unbekannter Typ (z. B. 07d1): einmal pro Typ voll dumpen ──
  if (seenTypes[pt]) return;          // nur das ERSTE Paket je Typ
  seenTypes[pt] = true;
  const w = words(buf, ds);
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`[?] Pakettyp ${pt} (=${parseInt(pt,16)})  Modell=${loc.model}  ${buf.length}B  dataStart=${ds}  ${w.length} Register`);
  console.log(`    Word@+0=${buf.readUInt16BE(ds).toString(16)}  Word@+2(=Marker)=${pt}  base=${parseInt(pt,16)+8}`);
  console.log(`    VOLLSTÄNDIGER RAW-FRAME (ab Byte 0, ${buf.length}B — für originalgetreues Seed-Template):`);
  console.log(buf.toString('hex'));
  console.log(`    RAW HEX (ab dataStart):`);
  console.log(buf.slice(ds).toString('hex'));
  console.log(`    Register-Dump (idx | hex | int16 | /10):`);
  w.forEach((v, k) => {
    const flag = plausTemp(v / 10) ? '  <temp?' : '';
    const hx = ((v < 0 ? v + 0x10000 : v)).toString(16).padStart(4, '0');
    console.log(`      [${String(k).padStart(2)}] ${hx} ${String(v).padStart(6)} ${(v/10).toFixed(1).padStart(7)}${flag}`);
  });
  console.log(`    ⤷ Diesen Block bitte komplett kopieren und an Claude geben.`);
});

client.on('error', err => console.error('MQTT-Fehler:', err.message));

process.on('SIGINT', () => {
  if (calibrated) console.log(`\n📌 Gefundene Basis: TYPEB_BASE=${calibrated}`);
  client.end(); process.exit(0);
});
