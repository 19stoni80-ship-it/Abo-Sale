# Hinweise für Claude

- Landingpage `site/index.html`, Verwaltung `site/verwaltung.html`, Bilder `site/img/`.
- Konto-Dienst `site/_server/server.js` (Node, SQLite in Volume `abo-data`): zentrale Anmeldung für alle Spiele, Cookie `tsid` für `tonisteiner.com`. Die Spiele (`die-erben`, `der-ankick`, `global-1940`) fragen intern `http://abo-sale/api/me` ab (Gegenstück: `site/_server/sso.js` in deren Repositories). Volume `abo-data` nie löschen ohne Rückfrage.
- Live unter https://spiele.tonisteiner.com (Server `/opt/apps/abo-sale`, Container `abo-sale` im Docker-Netz `web` hinter Caddy). Manuell: `deploy.ps1`; automatisch nach `setup-autodeploy.ps1` bei jedem Push auf `main`.
- **Regel:** Vor einem Push immer zuerst Thomas fragen.
- Keine Schlüssel, Passwörter, Server-Adressen oder `.env`-Dateien ins Repository (es ist öffentlich).
- Server-Regeln: nur dieser Server; keine Firewall-/SSH-/Benutzer-Änderungen ohne Rückfrage; vor dem Löschen von Containern, Volumes oder Daten fragen. Die Erben und Der Ankick laufen auf demselben Server – dort nur über deren eigene Repositories ändern.
- Fehlermeldungen an Claude: In der Verwaltung legt „An Claude“ → „An Claude übergeben“ die Meldung in `~/Desktop/Claude-Meldungen/meldung-<Nr>/` ab (`meldung.md` + `bild-1…3`). Schreibt Thomas im Chat „Meldung <Nr>“, diesen Ordner über die Geräte-Verbindung lesen, Bilder ansehen und im passenden Spiel-Repository nach der Ursache suchen.
