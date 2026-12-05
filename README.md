# Tonisteiner Spiele – Abo-Landingpage

Landingpage für das Spiele-Abo (Die Erben 1980, Der Ankick, Global 1940) **und zentraler Konto-Dienst**:
Wer sich hier anmeldet, ist auch in allen für ihn freigeschalteten Spielen angemeldet.
Gebaut und ausgeliefert wie die Spiele: Node-Server ohne Abhängigkeiten, SQLite im Volume `abo-data`, Container `abo-sale` im Docker-Netz `web` hinter Caddy.

## Gemeinsame Anmeldung – so funktioniert sie

1. Anmeldung auf `spiele.tonisteiner.com` setzt das Cookie `tsid` für die ganze Domain `tonisteiner.com`.
2. Kommt man damit zu `erben.`, `ankick.` oder `global-1940.tonisteiner.com`, fragt der Spielserver intern `http://abo-sale/api/me` (Docker-Netz `web`).
3. Ist das Konto aktiv, hat ein eigenes Passwort und ist für das Spiel freigeschaltet, nimmt das Spiel den **gleichnamigen** Zugang (oder legt ihn an) und setzt seine eigene Sitzung. Spielstände bleiben beim Spiel.
4. Abmelden – zentral oder im Spiel – beendet die Anmeldung überall. Sperren oder Freigabe entziehen wirkt spätestens nach 10 Minuten.
5. Die bisherigen Anmeldungen direkt im Spiel funktionieren weiter.

Der Spielserver-Teil liegt jeweils in `site/_server/sso.js` der Spiele-Repositories. Ausschalten im Spiel: Umgebungsvariable `SSO_URL=off`.

**Zugänge:** in der Verwaltung `https://spiele.tonisteiner.com/verwaltung` (Admin `thomas`). Gleicher Benutzername = gleiche Person in allen Spielen. Das Erst-Passwort des Admins zeigt `deploy.ps1` nach dem ersten Start an (`docker exec abo-sale cat /data/admin-erstpasswort.txt`).

Geplante Adresse: **https://spiele.tonisteiner.com** (Domain in `setup-autodeploy.ps1` und `deploy/caddy-add.sh` änderbar).

## Stand

- Entwurf ohne Preise – die Abo-Stufen (Probe, Spieler, Familie & Freunde) zeigen nur Leistungen.
- Spielvorstellungen als eigene Ansichten: `#die-erben`, `#der-ankick`, `#global-1940`.
- „Anmelden“ öffnet das Login-Fenster des Konto-Dienstes (inkl. Wechsel des Erst-Passworts).
- „Abo starten“ springt vorerst zum Abo-Abschnitt; die Bezahlung folgt.
- Platzhalter: `[TITEL]` (nächstes Spiel), `[ZEITRAUM]` (Aufbewahrung der Spielstände), `[FIRMA, ADRESSE]`.
- Impressum, Datenschutz, AGB und Widerrufsbelehrung fehlen noch – vor dem Livegang nötig.

## Aufbau

| Pfad | Zweck |
|---|---|
| `site/index.html` | Die komplette Landingpage mit Login-Fenster |
| `site/verwaltung.html` | Zugänge und Spiele-Freigaben (nur Admin) |
| `site/_server/server.js` | Konto-Dienst: `/api/login`, `/api/me`, `/api/logout`, `/api/password`, `/api/admin/…` |
| `site/img/` | Bilder (aus Die Erben 1980) |
| `Dockerfile`, `compose.yml` | Node-Container `abo-sale` im Docker-Netz `web`, Volume `abo-data`, ohne Port nach außen |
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
