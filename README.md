# Tonisteiner Spiele – Abo-Landingpage

Landingpage für das Spiele-Abo (Die Erben 1980, Der Ankick, Global 1940).
Eine statische Seite, gebaut und ausgeliefert wie **Die Erben 1980** (Caddy-Container im Docker-Netz `web`).

Geplante Adresse: **https://spiele.tonisteiner.com** (Domain in `setup-autodeploy.ps1` und `deploy/caddy-add.sh` änderbar).

## Stand

- Entwurf ohne Preise – die Abo-Stufen (Probe, Spieler, Familie & Freunde) zeigen nur Leistungen.
- Spielvorstellungen als eigene Ansichten: `#die-erben`, `#der-ankick`, `#global-1940`.
- „Anmelden“ öffnet ein Login-Fenster. Es nutzt dieselbe Schnittstelle wie Die Erben und Der Ankick (`/api/login`, `/api/me`, `/api/logout`). Solange `spiele.tonisteiner.com` noch keinen Konto-Dienst hat, weist das Fenster auf die Anmeldung direkt im Spiel hin.
- „Abo starten“ springt vorerst zum Abo-Abschnitt; die Bezahlung folgt.
- Platzhalter: `[TITEL]` (nächstes Spiel), `[ZEITRAUM]` (Aufbewahrung der Spielstände), `[FIRMA, ADRESSE]`.
- Impressum, Datenschutz, AGB und Widerrufsbelehrung fehlen noch – vor dem Livegang nötig.

## Aufbau

| Pfad | Zweck |
|---|---|
| `site/index.html` | Die komplette Landingpage |
| `site/img/` | Bilder (aus Die Erben 1980) |
| `Dockerfile`, `compose.yml` | Kleiner Caddy-Container `abo-sale` im Docker-Netz `web`, ohne Port nach außen |
| `.github/workflows/deploy.yml` | Automatischer Deploy bei jedem Push auf `main` (erst nach der Einrichtung aktiv) |
| `deploy/server-deploy.sh` | Empfangsskript am Server (`/opt/apps/abo-sale/`) |
| `deploy/caddy-add.sh` | Trägt die Domain einmalig in `/opt/caddy/conf/Caddyfile` ein |
| `deploy.ps1` | Manueller Deploy vom eigenen Rechner (wie bei Die Erben) |
| `setup-autodeploy.ps1` | Einmalige Einrichtung von Deploy-Schlüssel, Server und Caddy (Windows) |

## Einmalige Einrichtung

1. DNS: `spiele.tonisteiner.com` auf den Server zeigen lassen (wie `erben.tonisteiner.com`).
2. PowerShell im Repo-Ordner: `powershell -ExecutionPolicy Bypass -File .\setup-autodeploy.ps1`
   Voraussetzung: der SSH-Zugang `tonisteiner` aus Die Erben funktioniert.
3. Die drei Werte, die das Skript in die Zwischenablage legt, unter
   **Settings → Secrets and variables → Actions → New repository secret** speichern:
   `ABO_DEPLOY_KEY`, `ABO_KNOWN_HOSTS`, `ABO_DEPLOY_HOST`.

Bis die Secrets gesetzt sind, läuft der Workflow durch, ohne etwas zu tun.

**Wichtig:** Nicht den Deploy-Schlüssel von Die Erben hier eintragen – der Server führt für ihn das Erben-Skript aus.
Dieses Projekt bekommt seinen eigenen Schlüssel `abo-sale-deploy`.

## Geheimnisse

Keine Schlüssel, Passwörter oder Server-Adressen ins Repository – es ist öffentlich.
Der Deploy-Schlüssel liegt nur auf dem Rechner (`%USERPROFILE%\.ssh\abo-sale-deploy`) und als GitHub-Secret.

## Sperren des Deploy-Zugangs

Am Server in `~/.ssh/authorized_keys` die Zeile mit `abo-sale-deploy` löschen.
