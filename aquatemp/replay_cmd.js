#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════
//  replay_cmd.js — Mitgeschnittenen Befehl abspielen (CLOUD-FREI)
// ════════════════════════════════════════════════════════════════════
//
//  Spielt einen mit decode_capture.js gewonnenen ROH-Befehl ab — also
//  exakt die Bytes, die die Cloud auf  user/get  geschickt hat. Sobald
//  ein Befehl wirkt, brauchst du Cloud & App nie wieder.
//
//  Zwei Kanäle:
//    --mqtt  (Default)  Publish auf user/get am LOKALEN Mosquitto.
//    --rs485            Direkt in den RS485-Durchgang (Port 8899) schreiben.
//
//  Aufruf:
//    node replay_cmd.js on                 # benannten Befehl aus COMMANDS
//    node replay_cmd.js off
//    node replay_cmd.js raw <hexstring>    # beliebige Bytes
//    node replay_cmd.js on --rs485         # über Port 8899 statt MQTT
//
//  >>> NACH dem Capture die echten Hex-Werte unten in COMMANDS eintragen. <<<
// ════════════════════════════════════════════════════════════════════

const mqtt = require('mqtt');
const net  = require('net');

const PRODUCT_KEY = process.env.PRODUCT_KEY || '';
const DEVICE_CODE = process.env.DEVICE_CODE || '';
const TOPIC_CMD   = `/${PRODUCT_KEY}/${DEVICE_CODE}/user/get`;

const MQTT_URL  = 'mqtt://127.0.0.1:1883';
const RS485_HOST = process.env.RS485_HOST || '192.168.1.20';
const RS485_PORT = 8899;

// ── Hier die mitgeschnittenen user/get-Payloads eintragen (hex) ──────
//    Beispiel-Platzhalter — mit den echten Werten aus decode_capture.js
//    ersetzen! (Der txt-Dump zeigt meist JSON wie {"protocolCode":...}.)
const COMMANDS = {
  on:   '',   // <- hex des "Einschalten"-PUBLISH
  off:  '',   // <- hex des "Ausschalten"-PUBLISH
  // 'temp30': '...',
};

// ── Args ─────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const useRs485 = args.includes('--rs485');
const positional = args.filter(a => !a.startsWith('--'));
const verb = positional[0];

let payloadHex;
if (verb === 'raw') {
  payloadHex = (positional[1] || '').replace(/[^0-9a-fA-F]/g, '');
} else if (verb && COMMANDS[verb] !== undefined) {
  payloadHex = COMMANDS[verb];
} else {
  console.error('Befehl unbekannt. Nutze: on | off | raw <hex>   (+ optional --rs485)');
  console.error('Bekannte Befehle:', Object.keys(COMMANDS).join(', ') || '(noch keine — COMMANDS füllen)');
  process.exit(1);
}

if (!payloadHex) {
  console.error(`Für "${verb}" ist noch kein Hex-Wert hinterlegt.`);
  console.error('Erst capturen (capture/capture_mqtt.sh), auswerten (decode_capture.js),');
  console.error('dann den hex-Wert oben in COMMANDS eintragen.');
  process.exit(1);
}

const payload = Buffer.from(payloadHex, 'hex');
console.log(`Befehl "${verb}" (${payload.length} Bytes) via ${useRs485 ? 'RS485 :8899' : 'MQTT user/get'}`);
console.log(`hex: ${payload.toString('hex')}`);

// ── RS485-Kanal ──────────────────────────────────────────────────────
if (useRs485) {
  const sock = net.createConnection(RS485_PORT, RS485_HOST, () => {
    sock.write(payload, () => {
      console.log('Auf RS485-Bus geschrieben. Warte 8s auf Reaktion...');
      setTimeout(() => sock.destroy(), 8000);
    });
  });
  sock.on('data', d => console.log('RX:', d.toString('hex').slice(0, 80)));
  sock.on('error', e => console.error('RS485-Fehler:', e.message));
  sock.on('close', () => console.log('RS485-Verbindung geschlossen.'));

// ── MQTT-Kanal ───────────────────────────────────────────────────────
} else {
  const client = mqtt.connect(MQTT_URL, { clientId: 'cmd-replay' });
  client.on('connect', () => {
    client.publish(TOPIC_CMD, payload, { qos: 0 }, err => {
      if (err) console.error('Publish-Fehler:', err.message);
      else console.log(`Publiziert auf ${TOPIC_CMD}`);
      client.end();
    });
  });
  client.on('error', e => { console.error('MQTT-Fehler:', e.message); process.exit(1); });
}
