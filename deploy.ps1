# Tonisteiner Spiele – Abo-Landingpage auf den Server tonisteiner.com bringen
# Voraussetzung: der SSH-Zugang "tonisteiner" aus dem Projekt Die Erben 1980 funktioniert.
# Aufruf in PowerShell im Ordner dieser Datei:  powershell -ExecutionPolicy Bypass -File .\deploy.ps1
# Manueller Weg. Der automatische Deploy per Git-Push wird mit setup-autodeploy.ps1 eingerichtet.

$ErrorActionPreference = 'Stop'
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
ssh $HostAlias "mkdir -p $Remote/site/img"
Check 'Ordner anlegen'
scp "$Here\Dockerfile" "$Here\compose.yml" "$Here\deploy\caddy-add.sh" "$Here\deploy\server-deploy.sh" "${HostAlias}:$Remote/"
Check 'Dockerfile, compose.yml und Skripte kopieren'
scp "$Here\site\index.html" "${HostAlias}:$Remote/site/"
Check 'index.html kopieren'
scp "$Here\site\img\onkel.jpg" "$Here\site\img\karte.jpg" "$Here\site\img\piraten.jpg" "$Here\site\img\buero.jpg" "${HostAlias}:$Remote/site/img/"
Check 'Bilder kopieren'
ssh $HostAlias "sed -i 's/\r$//' $Remote/caddy-add.sh $Remote/server-deploy.sh && chmod 755 $Remote/caddy-add.sh $Remote/server-deploy.sh"
Check 'Skripte vorbereiten'

Step 'Schritt 3: Container bauen und starten'
ssh $HostAlias "cd $Remote && docker compose up -d --build && docker compose ps"
Check 'Container starten'

Step 'Schritt 4: Caddy (HTTPS) für die Domain einrichten'
ssh $HostAlias "bash $Remote/caddy-add.sh $Domain"
Check 'Caddy-Eintrag'

Step 'Schritt 5: Prüfen'
Start-Sleep -Seconds 5
curl.exe -sI "https://$Domain" | Select-Object -First 5
Write-Host "`nFertig. Die Seite liegt unter https://$Domain" -ForegroundColor Green
Read-Host 'Enter zum Beenden'
