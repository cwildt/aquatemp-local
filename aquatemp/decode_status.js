#!/usr/bin/env node
// ════════════════════════════════════════════════════════════════════
//  decode_status.js — WF-Payload als Modbus-Register dekodieren
// ════════════════════════════════════════════════════════════════════
//
//  DURCHBRUCH (22.06.2026, via Spec "302020-00000028" Sheet "PC1002 with
//  Centralized"): Der Payload ist ein Modbus-Register-Dump.
//
//      Payload-Register-Index k  ⇄  Modbus-Adresse (1009 + k)
//
//  Belegt durch: reg2→1011 Power, reg3→1012 Mode, reg4→1013 Solltemp(31.0),
//  reg7→1016 Eingang(33.0), reg29→1038 H24(-15.0).
//
//  WICHTIG: Der Typ-A-Payload (03e9) ist überwiegend der PARAMETER-/
//  KONFIG-Block (Adressen 1009–1091: H/F/P-Sollwerte). Die LIVE-SENSOREN
//  T01–T05 (Saug/Ein/Aus/Coil/Außen) liegen bei Adressen 2045–2049 und
//  sind NICHT in diesem Paket — die stecken vermutlich im bisher ignorierten
//  Typ-B-Paket (0443). Siehe aquatemp_addrmap.json (enthält auch 2011–2084).
//
//  Encoding (Spec "Data types", Sheet 2):
//    TEMP1 : signed, 0.1°C, Wert = T*10 (bit15=negativ); 65535 = Sensorfehler
//    DIGI1 : Einheit 1   (Anzeige = Wert)
//    DIGI2 : Einheit 10  (Anzeige = Wert*10)
//    DIGI3 : Einheit 100 (Anzeige = Wert*100)
//    DIGI4 : Einheit 5   (Anzeige = Wert*5)
//    DIGI5 : Einheit 0.1 (Anzeige = Wert/10)   z.B. Strom A, Druck bar
//    DIGI6 : Einheit 0.001
//
//  Modi:
//    node decode_status.js                 -> Referenz-Payload dekodieren
//    node decode_status.js <hex>           -> beliebigen Payload dekodieren
//    node decode_status.js <hexA> <hexB>   -> registerweise diffen
// ════════════════════════════════════════════════════════════════════

const fs = require("fs");
const path = require("path");

// Basis-Adresse wird AUTOMATISCH aus dem Block-Marker bestimmt:
//   Marker = 16-bit-Wort an Register-Index 1 (Word @ dataStart+2)
//   Basis  = Marker + 8   →   Adresse = Basis + Register-Index
//   03e9(1001)→1009 Steuerung/Parameter · 0443(1091)→1099 Abtau/EEV · 07d1(2001)→2009 Live-Sensoren
const MARKER_OFFSET = 8;
function baseOf(buf) { return buf.readUInt16BE(2) + MARKER_OFFSET; }

// Adress-Tabelle aus der Spec (Sheet "PC1002 with Centralized")
let ADDR = {};
try {
  ADDR = JSON.parse(
    fs.readFileSync(path.join(__dirname, "aquatemp_addrmap.json"), "utf8")
  );
} catch (e) {
  console.error("Hinweis: aquatemp_addrmap.json nicht gefunden — nur Rohwerte.");
}

const REF =
  "010103e900010001013600010001014a000000010001001e001e0055004b0000" +
  "00c0002e0046000500c8000200960032004b015e01ae003e003cff6a004b012c" +
  "01ae004600c800000014ff88003400030190009600960046006400140014001e" +
  "0073005a012c006e00000064032000320320003201f40008001400320190" +
  "00000000003202580000000100000000000000020078000500010000000a" +
  "000c000f00110000e51d";

function scale(typ, s, u) {
  switch (typ) {
    case "TEMP1":
      return u === 65535 ? "FAULT" : (s / 10).toFixed(1) + "°C";
    case "DIGI1":
      return String(u);
    case "DIGI2":
      return String(u * 10);
    case "DIGI3":
      return String(u * 100);
    case "DIGI4":
      return String(u * 5);
    case "DIGI5":
      return (u / 10).toFixed(1);
    case "DIGI6":
      return (u / 1000).toFixed(3);
    default:
      return String(u);
  }
}

function dump(hex) {
  const buf = Buffer.from(hex, "hex");
  const n = Math.floor(buf.length / 2);
  const BASE = baseOf(buf);
  console.log(`Bytes: ${buf.length}  Register: ${n}  Marker=${buf.readUInt16BE(2).toString(16)}  (addr = ${BASE} + reg)`);
  console.log("reg addr  hex   raw    code   type   value      Bedeutung");
  console.log("─── ────  ────  ─────  ─────  ─────  ─────────  ──────────────────────");
  for (let k = 0; k < n; k++) {
    const off = k * 2;
    const s = buf.readInt16BE(off);
    const u = buf.readUInt16BE(off);
    const addr = BASE + k;
    const meta = ADDR[addr] || ["", "(reserviert/undokumentiert)", ""];
    const [code, desc, typ] = meta;
    const val = typ ? scale(typ, s, u) : String(u);
    console.log(
      String(k).padStart(3),
      String(addr).padStart(4),
      buf.slice(off, off + 2).toString("hex"),
      String(s).padStart(6),
      (code || "").padStart(5),
      (typ || "").padStart(5),
      val.padStart(9),
      desc.slice(0, 46)
    );
  }
}

function diff(hexA, hexB) {
  const a = Buffer.from(hexA, "hex");
  const b = Buffer.from(hexB, "hex");
  const n = Math.min(a.length, b.length) >> 1;
  const BASE = baseOf(a);
  console.log("Register-Diff (nur geänderte):");
  console.log("reg addr  code   A          B          Bedeutung");
  let any = false;
  for (let k = 0; k < n; k++) {
    const off = k * 2;
    if (a.readUInt16BE(off) !== b.readUInt16BE(off)) {
      any = true;
      const addr = BASE + k;
      const meta = ADDR[addr] || ["", "", ""];
      const [code, desc, typ] = meta;
      const va = typ ? scale(typ, a.readInt16BE(off), a.readUInt16BE(off)) : a.readUInt16BE(off);
      const vb = typ ? scale(typ, b.readInt16BE(off), b.readUInt16BE(off)) : b.readUInt16BE(off);
      console.log(
        String(k).padStart(3),
        String(addr).padStart(4),
        (code || "").padStart(5),
        String(va).padStart(10),
        String(vb).padStart(10),
        " " + desc.slice(0, 40)
      );
    }
  }
  if (!any) console.log("  (keine Unterschiede)");
}

const args = process.argv.slice(2);
if (args.length === 2) diff(args[0], args[1]);
else dump(args[0] || REF);
