# Tonisteiner Spiele – Abo-Landingpage auf den Server tonisteiner.com bringen
# Voraussetzung: der SSH-Zugang "tonisteiner" aus dem Projekt Die Erben 1980 funktioniert.
# Aufruf in PowerShell im Ordner dieser Datei:  powershell -ExecutionPolicy Bypass -File .\deploy.ps1
# Manueller Weg. Der automatische Deploy per Git-Push wird mit setup-autodeploy.ps1 eingerichtet.

$ErrorActionPreference = 'Stop'
trap { Write-Host "`nFEHLER: $($_.Exception.Message)" -ForegroundColor Red; Write-Host 'Bitte ein Bildschirmfoto an Claude schicken.'; Read-Host 'Enter zum Beenden'; exit 1 }
$Domain    = 'spiele.tonisteiner.com'
$HostAlias = 'tonisteiner'
$Remote    = '/opt/apps/abo-sale'
$Here      = Split-Path -Parent $MyInvocation.MyCommand.Path

function Step($t) { Write-Host "`n=== $t ===" -ForegroundColor Cyan }
function Check($what) { if ($LASTEXITCODE -ne 0) { Write-Host "FEHLER bei: $what (Code $LASTEXITCODE)" -ForegroundColor Red; Read-Host 'Enter zum Beenden'; exit 1 } }

Step 'Schritt 1: Verbindung zum Server prüfen'
ssh -o BatchMode=yes $HostAlias 'whoami && docker ps --format "{{.Names}}"'
Check 'SSH-Verbindung (zuerst im Projekt Die Erben deploy.ps1 ausführen)'

Step 'Schritt 2: Dateien auf den Server kopieren'
ssh $HostAlias "mkdir -p $Remote"
Check 'Ordner anlegen'
scp "$Here\Dockerfile" "$Here\compose.yml" "$Here\deploy\caddy-add.sh" "$Here\deploy\server-deploy.sh" "${HostAlias}:$Remote/"
Check 'Dockerfile, compose.yml und Skripte kopieren'
ssh $HostAlias "rm -rf $Remote/site.neu"
scp -r "$Here\site" "${HostAlias}:$Remote/site.neu"
Check 'Seite und Konto-Dienst kopieren'
ssh $HostAlias "rm -rf $Remote/site && mv $Remote/site.neu $Remote/site && sed -i 's/\r$//' $Remote/caddy-add.sh $Remote/server-deploy.sh && chmod 755 $Remote/caddy-add.sh $Remote/server-deploy.sh"
Check 'Dateien übernehmen'

Step 'Schritt 3: Container bauen und starten'
ssh $HostAlias "cd $Remote && docker compose up -d --build && docker compose ps"
Check 'Container starten'

Step 'Schritt 4: Caddy (HTTPS) für die Domain einrichten'
ssh $HostAlias "bash $Remote/caddy-add.sh $Domain"
Check 'Caddy-Eintrag'

Step 'Schritt 5: Prüfen'
Start-Sleep -Seconds 5
curl.exe -sI "https://$Domain" | Select-Object -First 5
Step 'Schritt 6: Erst-Passwort des Admins (nur beim allerersten Start vorhanden)'
ssh $HostAlias "docker exec abo-sale cat /data/admin-erstpasswort.txt 2>/dev/null || echo 'Kein Erst-Passwort mehr vorhanden - der Admin hat schon ein eigenes Passwort.'"
Write-Host "`nFertig. Die Seite liegt unter https://$Domain - Verwaltung: https://$Domain/verwaltung" -ForegroundColor Green
Read-Host 'Enter zum Beenden'
