# Protokoll-Dokumentation

Reverse-Engineering des binären AquaTemp/PHNIX-Protokolls (WiFi-Modul HF-LPT230). Grundlage: Mitschnitte echter Pakete + OEM-Modbus-Spezifikation „302020-00000028" (Blatt „PC1002 with Centralized", 9600 bps).

## 1. Transport

- Das Modul nutzt **MQTT 3.1** (Protokollname `MQIsdp`, Version `0x03`) — **nicht** 3.1.1. Mosquitto spricht das nativ; viele JS-Broker (z. B. aedes) nicht.
- Plain TCP auf Port **1883**, kein TLS.
- Topics:
  - `…/user/update` — Gerät → Broker (Status, binär)
  - `…/user/get` — Broker → Gerät (Steuerbefehle, binär)
- Topic-Schema: `/<PRODUCT_KEY>/<DEVICE_CODE>/user/update`

## 2. Frame-Struktur

```
[ 7-Byte-Header ][ "WF…modell" 0x00 +Padding ][ Register (16-bit BE) … ][ CRC16 ]
       │  └─ Byte 2-3 = Block-Marker
       └─ konstant je Gerät (nur Marker wechselt)
```

- `dataStart` = Position nach Modellname-Nullbyte + 4 Padding-Bytes (bei WF2105180180 = Byte 23).
- Die **letzten 2 Bytes sind CRC16/Modbus** (Poly `0xA001`, Init `0xFFFF`) über den **gesamten Frame** `[0 … len-2]`, **little-endian** angehängt.
- ⚠️ Jeder Steuerbefehl muss die CRC neu berechnen, sonst wird der Frame verworfen.

## 3. Adress-Mapping

Das Wort bei `dataStart+2` ist ein **Block-Marker**, kein „Pakettyp". Es gilt:

```
Basis-Adresse  = Marker + 8
Modbus-Adresse = Basis + Register-Index
```

| Marker | =dez | Basis | Adressbereich | Inhalt |
|---|---|---|---|---|
| `03e9` | 1001 | 1009 | 1011–1091 | Steuerung + H/F/P-Parameter |
| `0443` | 1091 | 1099 | 1101–1161 | Abtau-/EEV-/R-Sollwerte |
| `07d1` | 2001 | 2009 | 2011–2084 | **Live-Status + Sensoren** |

Belegt durch exakte Treffer: `reg2→1011` Power, `reg3→1012` Mode, `reg4→1013` Soll, `reg7→1016` Eingang.

## 4. Encoding (Spec „Data types")

| Typ | Formel | Beispiel |
|---|---|---|
| `TEMP1` | signed, **Wert/10**; `65535` = Sensorfehler | `0136`=310 → 31.0 °C |
| `DIGI1` | Wert × 1 | Frequenz, Flags |
| `DIGI2` | Wert × 10 | Lüfterdrehzahl |
| `DIGI5` | Wert / 10 | Strom (A), Druck (bar) |

## 5. Wichtige Register

| Adresse | Code | Bedeutung | Typ | R/W |
|---|---|---|---|---|
| 1011 | — | Power (0/1) | DIGI1 | ✅ |
| 1012 | — | Mode (0=Kühl,1=Heiz,2=Auto) | DIGI1 | ✅ |
| 1013 | — | Solltemperatur (Set_Temp) | TEMP1 | ✅ |
| 1016 | — | Eingangstemperatur | TEMP1 | r |
| 1135/1136/1137 | R01/R02/R03 | Soll Kühlen/Heizen/Auto | TEMP1 | ✅ |
| 1142/1143 | R10/R11 | Min/Max Heizen-Sollwert | TEMP1 | r |
| 2011/2012 | — | Live-Status Power / Mode | DIGI1 | r |
| 2020–2023 | O06–O09 | EEV, Verdichterfrequenz, Strom, IPM | — | r |
| 2045–2050 | T01–T06 | Saug/Ein/Aus/Coil/Außen/Abgas | TEMP1 | r |

> Manche Geräte nutzen **`Set_Temp` (1013) gar nicht** und führen den aktiven Sollwert in **`R02`** (Heizen). Deshalb schreibt `set_temp` sicherheitshalber R01/R02/R03 gleichzeitig.

## 6. Steuerung

Das Gerät versteht **keine** JSON-`protocol_code`-Befehle (das ist eine reine Cloud-Abstraktion). Es spricht nur das binäre Registerformat. Funktionierender Ansatz:

1. Zuletzt empfangenes Paket des passenden Blocks als Vorlage nehmen.
2. Zielregister überschreiben (Sollwert = °C × 10).
3. **CRC16 neu berechnen.**
4. Auf `…/user/get` publizieren.

Verifiziert: Solltemperatur, An/Aus und Modus werden so angenommen — komplett ohne Cloud.

## 7. Credentials

- `DEVICE_CODE` = MAC des Moduls ohne `:` (z. B. `AABBCCDDEEFF`).
- Beim Start sendet das Modul `POST cloud.linked-go.com:84/cloudservice/api/phnixiot/queryiotdevice.json` mit `{"device_code":"…"}`; die Antwort liefert `product_key` und `device_secret`.
- Einmalig **vor** der DNS-Umleitung mitschneiden (z. B. mit `tcpdump`/Proxy), danach in `.env` eintragen.

## 8. RS485-Alternative

Port **8899** des HF-LPT230 ist ein transparenter TCP→RS485-Durchgang: dort laufen dieselben WF-Frames direkt über den Bus. `replay_cmd.js --rs485` kann Befehle dort einspeisen, falls der MQTT-Weg einmal nicht greift. Echtes Modbus RTU (Funktion 03/16) auf Port 502 ist beim getesteten Gerät deaktiviert.
