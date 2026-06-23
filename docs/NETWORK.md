# Netzwerk-Einrichtung (DNS-Umleitung)

Damit die Wärmepumpe statt der Hersteller-Cloud deinen Docker-Host erreicht, müssen drei Hostnamen auf die **IP des Hosts** (`HOST_IP`) zeigen.

## DNS-Overrides (jeder Router/Resolver)

| Hostname | Ziel |
|---|---|
| `cloud.linked-go.com` | `<HOST_IP>` |
| `<PRODUCT_KEY>.iot-as-mqtt.cn-shanghai.aliyuncs.com` | `<HOST_IP>` |
| `eu-central-prod.mqtt.iotgds.aliyuncs.com` | `<HOST_IP>` |

Funktioniert mit Pi-hole, AdGuard Home, OPNsense/pfSense (Unbound „Host Overrides"), Fritz!Box (eingeschränkt) und UniFi.

## UniFi (Besonderheiten)

UniFi braucht zusätzlich NAT, weil der Traffic sonst asymmetrisch geroutet wird.

### DNS

Settings → Routing → DNS (oder pro Netzwerk) die Hostnamen auf `HOST_IP` setzen.

### NAT-Regeln

| Typ | Source | Destination | Port | Translated |
|---|---|---|---|---|
| Destination NAT | `<MODUL_IP>` | Any | 1883 | `<HOST_IP>:1883` |
| Masquerade | `<MODUL_IP>` | `<HOST_IP>` | 1883 | — |

Beide Regeln müssen aktiv sein; die Masquerade ist entscheidend für korrektes Rückrouting.

### OVS-Flows (nur Synology mit Open vSwitch, nach Neustart neu setzen)

Wenn der Docker-Host eine Synology mit aktiviertem Open vSwitch ist, kann lokaler Verkehr sonst nicht zum Host-Stack gelangen:

```bash
sudo ovs-ofctl add-flow ovs_bond0 "priority=100,tcp,in_port=1,tp_dst=1883,actions=LOCAL"
sudo ovs-ofctl add-flow ovs_bond0 "priority=100,tcp,in_port=2,tp_dst=1883,actions=LOCAL"
```

> Diese Flows sind **nicht persistent** — nach einem NAS-Neustart erneut setzen (z. B. via Aufgabenplaner @reboot).

## Verifizieren

```bash
# Sieht der Host die MQTT-Verbindung des Geräts?
sudo tcpdump -ni any port 1883

# Kommen Statuswerte an?
curl http://<HOST_IP>:3000/status
```

`"connected": true` plus gefüllte Sensorwerte = alles korrekt.

## Zurück zur Cloud

Einfach die DNS-Overrides entfernen — das Gerät verbindet sich wieder normal mit der Hersteller-Cloud (App funktioniert dann wieder).
