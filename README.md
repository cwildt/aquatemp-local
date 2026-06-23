<p align="center">
  <img src="assets/banner.png" alt="AquaTemp Local" width="100%">
</p>

# AquaTemp Local 🌊♨️

**Vollständig lokale, cloud-freie Steuerung von AquaTemp / PHNIX Wärmepumpen (WiFi-Modul HF-LPT230).**

Diese Lösung fängt die Wärmepumpe ab, bevor sie die Hersteller-Cloud (Alibaba IoT in China) erreicht, dekodiert das binäre MQTT-Protokoll und stellt Status **und Steuerung** über eine lokale REST-API plus ein mobiles Dashboard bereit — komplett ohne Cloud, ohne App, ohne Internet.

> Status-Empfang ✅ · Live-Sensoren ✅ · Solltemperatur ✅ · An/Aus ✅ · Modus ✅ — alles cloud-frei und physisch verifiziert.

```
   Wärmepumpe                Router (DNS-Override)            Docker-Host
  ┌───────────┐   WiFi      ┌──────────────────┐           ┌──────────────────────────┐
  │ HF-LPT230 │────────────▶│ cloud.linked-go  │──────────▶│ :84  HTTP (Credentials)  │
  │  (MQTT)   │             │ *.iot-as-mqtt…   │           │ :1883 Mosquitto          │
  └───────────┘             └──────────────────┘           │ :3000 server.js + API    │
        ▲                                                   │        + Dashboard       │
        └───────────────  Steuerbefehle (user/get)  ────────┘                          │
                                                            └──────────────────────────┘
```

---

## Was es kann

- **Liest** alle Live-Werte: Solltemperatur, Ein-/Auslauf-, Außen-, Verdampfer-(Coil)-, Saug- und Abgastemperatur, Verdichterfrequenz und -strom, EEV-Schritte, An/Aus, Modus.
- **Steuert** Solltemperatur, An/Aus und Modus (Heizen/Kühlen/Auto) über einen binären Register-Write — exakt das Format, das die Pumpe versteht.
- **REST-API** (`/status`, `/registers`, `/control`) für Home Assistant, ProCon.IP, Node-RED & Co.
- **Mobiles Dashboard** direkt eingebaut (`http://<host>:3000/`).
- **Diagnose-Tools** zum Mitschneiden und Dekodieren der Pakete.

---

## Wie es funktioniert (Kurzfassung)

Das HF-LPT230-WiFi-Modul spricht beim Start drei Dinge an: einen HTTP-Registrierungsserver, dann einen MQTT-Broker in der Alibaba-Cloud. Über **DNS-Umleitung im Router** zeigen wir beide Hostnamen auf den eigenen Server. Dort:

1. **Port 84** beantwortet die HTTP-Registrierung mit den Geräte-Credentials.
2. **Mosquitto (Port 1883)** nimmt die MQTT-Verbindung des Geräts entgegen (MQTT 3.1!).
3. **`server.js`** abonniert die Status-Topics, dekodiert die binären Payloads und sendet Steuerbefehle zurück.

Das Binärprotokoll ist ein **Modbus-Register-Dump**. Details siehe [docs/PROTOCOL.md](docs/PROTOCOL.md). Kurz:

```
Frame: [7-Byte-Header  Marker@Byte2][ "WF…" 00 +Padding ][ Register (16-bit BE) ][ CRC16/Modbus LE ]
Basis-Adresse = Marker + 8     →     Modbus-Adresse = Basis + Register-Index
```

Marker `03e9`→Steuerung/Parameter, `0443`→Sollwerte/Abtau, `07d1`→Live-Sensoren. Temperaturen sind `signed/10`. **Steuerbefehle müssen die CRC16 neu berechnen**, sonst verwirft die Pumpe den Frame.

---

## Voraussetzungen

- AquaTemp / PHNIX (Hi-Temp, Hayward u. a.) Wärmepumpe mit **HF-LPT230**-WiFi-Modul.
- Ein Docker-Host im selben Netz (NAS, Raspberry Pi, Mini-PC …).
- Ein Router, in dem du **DNS-Einträge überschreiben** kannst (UniFi, OPNsense, Pi-hole, AdGuard …).

---

## Installation

### 1. Repository holen & konfigurieren

```bash
git clone https://github.com/cwildt/aquatemp-local.git
cd aquatemp-local
cp .env.example .env
nano .env          # DEVICE_CODE, PRODUCT_KEY, DEVICE_SECRET, HOST_IP eintragen
```

→ Wie du an `DEVICE_CODE`/`PRODUCT_KEY`/`DEVICE_SECRET` kommst: siehe [Credentials ermitteln](#credentials-ermitteln).

### 2. DNS im Router umleiten

Lege Override-Einträge an, die auf die **IP deines Docker-Hosts** zeigen:

| Hostname | Ziel |
|---|---|
| `cloud.linked-go.com` | `<HOST_IP>` |
| `<PRODUCT_KEY>.iot-as-mqtt.cn-shanghai.aliyuncs.com` | `<HOST_IP>` |
| `eu-central-prod.mqtt.iotgds.aliyuncs.com` | `<HOST_IP>` |

Bei UniFi zusätzlich NAT/Masquerade nötig — siehe [docs/NETWORK.md](docs/NETWORK.md).

### 3. Starten

```bash
docker compose up -d --build
```

### 4. Prüfen

```bash
curl http://<HOST_IP>:3000/status
```

Sobald `"connected": true` erscheint und Sensorwerte gefüllt sind, läuft alles. Dashboard öffnen: **`http://<HOST_IP>:3000/`**

---

## Nutzung

### REST-API

```
GET  /status      → kompletter Status als JSON
GET  /registers   → alle dekodierten Register (Debug)
POST /control     → Steuerbefehl
     {"code":"set_temp","value":"30"}   Solltemperatur in °C
     {"code":"power","value":"1"}        1=an, 0=aus
     {"code":"mode","value":"1"}         0=Kühlen, 1=Heizen, 2=Auto
```

Beispiel:

```bash
curl -X POST http://<HOST_IP>:3000/control \
  -H "Content-Type: application/json" -d '{"code":"set_temp","value":"30"}'
```

### Dashboard

<p align="center">
  <img src="assets/dashboard.png" alt="AquaTemp Dashboard" width="300">
</p>

Eingebaut unter `http://<HOST_IP>:3000/`. In andere Oberflächen (ProCon.IP, eigene Seite) per iframe einbinden:

```html
<iframe src="http://<HOST_IP>:3000/" style="width:100%;max-width:520px;height:780px;border:0"></iframe>
```

### Home Assistant

```yaml
# configuration.yaml
sensor:
  - platform: rest
    name: aquatemp
    resource: http://<HOST_IP>:3000/status
    value_template: "{{ value_json.temp_inlet }}"
    json_attributes: [power, mode_label, temp_set, temp_ambient, temp_coil, temp_outlet]
rest_command:
  aquatemp_set_temp:
    url: http://<HOST_IP>:3000/control
    method: POST
    content_type: "application/json"
    payload: '{"code":"set_temp","value":"{{ temp }}"}'
```

---

## Steuerung & Seeds

Die Steuerung sendet das zuletzt empfangene Paket des passenden Blocks mit geändertem Register und **neu berechneter CRC** zurück. Die Blöcke `03e9` (Power/Mode) und `0443` (Sollwert) sendet das Gerät aber **nur bei Änderungen**, nicht periodisch.

Damit die Steuerung sofort nach dem Start funktioniert, kannst du **Seed-Templates** hinterlegen:

```bash
cp aquatemp/seeds.example.json aquatemp/seeds.json
```

⚠️ **Die Beispiel-Seeds stammen vom Modell WF2105180180.** Für dein Gerät eigene Frames aufzeichnen:

```bash
docker exec aquatemp node /app/analyze.js
# am Gerät einmal Solltemp ändern / ein-aus schalten → Frame erscheint
# Zeile "VOLLSTÄNDIGER RAW-FRAME (ab Byte 0)" in seeds.json eintragen
```

Alternativ einfach das Gerät die Blöcke einmal senden lassen (Wert am Panel ändern) — `server.js` merkt sich dann automatisch ein Live-Template.

---

## Diagnose-Tools

| Tool | Zweck |
|---|---|
| `node analyze.js` | Pakete live mitschneiden, Typ-B-Block kalibrieren, vollständige Frames dumpen |
| `node decode_status.js <hex>` | Beliebigen Payload dekodieren (Adresse, Code, Wert) |
| `node decode_status.js <hexA> <hexB>` | Zwei Payloads registerweise diffen |
| `node replay_cmd.js raw <hex> [--rs485]` | Rohbefehl über MQTT oder RS485 (Port 8899) abspielen |

---

## Credentials ermitteln

`PRODUCT_KEY` und `DEVICE_SECRET` liefert der Hersteller-Cloud-Endpunkt bei der Registrierung. Am einfachsten **einmalig** mitschneiden, bevor die DNS-Umleitung aktiv ist:

- Das Modul sendet beim Start: `POST cloud.linked-go.com:84/cloudservice/api/phnixiot/queryiotdevice.json` mit `{"device_code":"<MAC ohne :>"}`.
- Die Antwort enthält `product_key` und `device_secret`.

`DEVICE_CODE` ist die **MAC-Adresse des Moduls ohne Doppelpunkte** (z. B. `AABBCCDDEEFF`). Details und Capture-Methoden in [docs/PROTOCOL.md](docs/PROTOCOL.md).

---

## Projektstruktur

```
aquatemp-local/
├── docker-compose.yml        # Mosquitto + AquaTemp-Dienst
├── .env.example              # Konfigurationsvorlage
├── aquatemp/
│   ├── server.js             # Decoder + REST-API + Steuerung + Dashboard
│   ├── aquatemp_addrmap.json # Modbus-Adresstabelle (aus OEM-Spec)
│   ├── aquatemp-dashboard.html
│   ├── analyze.js            # Sniffer / Kalibrierung
│   ├── decode_status.js      # Offline-Decoder
│   ├── replay_cmd.js         # Befehls-Replay (MQTT/RS485)
│   ├── seeds.example.json    # Beispiel-Steuer-Templates (gerätespezifisch!)
│   └── Dockerfile
├── mosquitto/mosquitto.conf
└── docs/PROTOCOL.md, NETWORK.md
```

---

## Danksagung & verwandte Projekte

Das **Cloud-Protokoll** (HTTP-API) basiert auf der Vorarbeit der Community:
[dst6se/aquatemp](https://github.com/dst6se/aquatemp), [radical-squared/aquatemp](https://github.com/radical-squared/aquatemp) und dem [Home-Assistant-Forum](https://community.home-assistant.io/t/aquatemp-heat-pump-controller-integration-custom-climate-entity/334594).

Das **binäre lokale MQTT-/Modbus-Protokoll** wurde für dieses Projekt von Grund auf reverse-engineered (Register-Mapping, TEMP1-Encoding, CRC16) — das war bisher nicht öffentlich dokumentiert. Grundlage war die OEM-Modbus-Spezifikation „302020-00000028".

## Haftungsausschluss

Inoffizielles Projekt, keine Verbindung zu AquaTemp/PHNIX. Eingriffe in die Gerätekommunikation erfolgen auf eigene Gefahr und können Garantieansprüche berühren. Keine Gewähr für Schäden.

## Lizenz

[MIT](LICENSE)
