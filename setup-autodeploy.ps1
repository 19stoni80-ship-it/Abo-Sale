# Einmalige Einrichtung des automatischen Deploys (GitHub Actions -> tonisteiner.com) für die Abo-Landingpage
# Voraussetzung: der SSH-Zugang "tonisteiner" aus dem Projekt Die Erben 1980 funktioniert (Eintrag in %USERPROFILE%\.ssh\config).
# Aufruf in PowerShell im Ordner dieser Datei:
#   powershell -ExecutionPolicy Bypass -File .\setup-autodeploy.ps1
#
# Was passiert:
#  1. Ein EIGENER Deploy-Schlüssel nur für dieses Repository wird erstellt (%USERPROFILE%\.ssh\abo-sale-deploy).
#     Nicht den Schlüssel von Die Erben verwenden – der würde am Server das Spiel überschreiben.
#  2. Das Empfangsskript server-deploy.sh kommt nach /opt/apps/abo-sale.
#  3. NACH IHRER BESTÄTIGUNG wird der Schlüssel am Server eingetragen – stark eingeschränkt:
#     Er darf ausschließlich /opt/apps/abo-sale/server-deploy.sh ausführen (kein Login, keine Shell, kein Tunnel).
#  4. Ein Test-Deploy läuft, Caddy wird für die Domain eingerichtet.
#  5. Die drei Werte für GitHub (ABO_DEPLOY_KEY, ABO_KNOWN_HOSTS, ABO_DEPLOY_HOST) kommen nacheinander in die Zwischenablage.

$ErrorActionPreference = 'Stop'
# Bei einem Fehler das Fenster nicht einfach schließen, sondern die Meldung zeigen
trap { Write-Host "`nFEHLER: $($_.Exception.Message)" -ForegroundColor Red; Write-Host 'Bitte ein Bildschirmfoto an Claude schicken.'; Read-Host 'Enter zum Beenden'; exit 1 }
$Here   = Split-Path -Parent $MyInvocation.MyCommand.Path
$Domain = 'spiele.tonisteiner.com'
$App    = '/opt/apps/abo-sale'
$Key    = Join-Path $env:USERPROFILE '.ssh\abo-sale-deploy'
function Step($t) { Write-Host "`n=== $t ===" -ForegroundColor Cyan }

Step 'Verbindung zum Server prüfen'
ssh -o BatchMode=yes tonisteiner 'whoami'
if ($LASTEXITCODE -ne 0) { Write-Host 'Keine Verbindung – bitte zuerst im Projekt Die Erben deploy.ps1 erfolgreich ausführen.' -ForegroundColor Red; Read-Host 'Enter'; exit 1 }
# Server-Adresse und Benutzer aus der eigenen SSH-Konfiguration – sie stehen bewusst nicht im (öffentlichen) Repository
$cfg  = ssh -G tonisteiner
$Ip   = (($cfg | Select-String '^hostname ') -replace '^hostname ', '').Trim()
$User = (($cfg | Select-String '^user ') -replace '^user ', '').Trim()
Write-Host "Server: $User@$Ip"

Step '1. Deploy-Schlüssel für GitHub'
if (-not (Test-Path $Key)) {
  # leere Passphrase – PowerShell 5 und 7 übergeben leere Argumente unterschiedlich
  if ($PSVersionTable.PSVersion.Major -ge 7) { ssh-keygen -t ed25519 -N '' -C 'abo-sale-deploy' -f $Key | Out-Null }
  else { ssh-keygen -t ed25519 -N '""' -C 'abo-sale-deploy' -f $Key | Out-Null }
  Write-Host "Erstellt: $Key"
} else { Write-Host "Vorhanden: $Key" }
$Pub = (Get-Content "$Key.pub" -Raw).Trim()

Step '2. Empfangsskript und Caddy-Skript auf den Server'
ssh tonisteiner "mkdir -p $App"
scp "$Here\deploy\server-deploy.sh" "$Here\deploy\caddy-add.sh" "tonisteiner:$App/"
ssh tonisteiner "sed -i 's/\r$//' $App/server-deploy.sh $App/caddy-add.sh && chmod 755 $App/server-deploy.sh $App/caddy-add.sh"

Step '3. Deploy-Schlüssel am Server eintragen'
$Line = "command=`"$App/server-deploy.sh`",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty $Pub"
Write-Host 'Folgende Zeile wird in ~/.ssh/authorized_keys am Server ergänzt:' -ForegroundColor Yellow
Write-Host $Line
Write-Host 'Der Schlüssel kann damit NUR die Abo-Landingpage aktualisieren – sonst nichts. Ihr eigener Zugang und Die Erben bleiben unverändert.'
$ok = Read-Host 'Eintragen? (j/n)'
if ($ok -notmatch '^[jJyY]') { Write-Host 'Abgebrochen – am Server wurde nichts eingetragen.'; Read-Host 'Enter'; exit 0 }
$tmp = Join-Path $env:TEMP 'abo-sale-authkey.txt'
[IO.File]::WriteAllText($tmp, "$Line`n")
scp $tmp "tonisteiner:/tmp/abo-sale-authkey.txt"
Remove-Item $tmp
ssh tonisteiner "grep -q 'abo-sale-deploy' ~/.ssh/authorized_keys && echo 'Schlüssel war schon eingetragen.' || (cat /tmp/abo-sale-authkey.txt >> ~/.ssh/authorized_keys && echo 'Schlüssel eingetragen.'); rm -f /tmp/abo-sale-authkey.txt"

Step '4. Test-Deploy mit dem neuen Schlüssel'
Push-Location $Here
$keyQ = '"' + $Key + '"'
cmd /c "tar -czf - site Dockerfile compose.yml | ssh -i $keyQ -o IdentitiesOnly=yes -o BatchMode=yes $User@$Ip"
$rc = $LASTEXITCODE
Pop-Location
if ($rc -ne 0) { Write-Host "Test-Deploy fehlgeschlagen (Code $rc). Bitte Bildschirmfoto an Claude schicken." -ForegroundColor Red; Read-Host 'Enter'; exit 1 }
Write-Host 'Test-Deploy erfolgreich.' -ForegroundColor Green
ssh tonisteiner "bash $App/caddy-add.sh $Domain"

Step '5. Werte für GitHub (Repository Abo-Sale > Settings > Secrets and variables > Actions > New repository secret)'
Set-Clipboard -Value (Get-Content $Key -Raw)
Write-Host 'In der Zwischenablage: ABO_DEPLOY_KEY (privater Deploy-Schlüssel).' -ForegroundColor Yellow
Write-Host 'In GitHub: Name = ABO_DEPLOY_KEY, Wert = mit Strg+V einfügen, speichern.'
Read-Host 'Danach Enter drücken'
# Fingerabdruck des Servers: direkt über den bestehenden SSH-Zugang aus dem Server-Schlüssel lesen
$hk = (ssh -o BatchMode=yes tonisteiner "cat /etc/ssh/ssh_host_ed25519_key.pub" | Out-String).Trim()
$parts = $hk -split '\s+'
if ($parts.Count -ge 2 -and $parts[0] -eq 'ssh-ed25519') { $kh = "$Ip $($parts[0]) $($parts[1])" }
else {
  # Ersatzweg: ssh-keyscan (schreibt Hinweise auf stderr – über cmd ausgeblendet)
  $kh = ((cmd /c "ssh-keyscan -t ed25519 $Ip 2>nul") | Where-Object { $_ -and -not $_.StartsWith('#') }) -join "`n"
}
if (-not $kh) { Write-Host 'Der Fingerabdruck des Servers konnte nicht gelesen werden.' -ForegroundColor Red; Read-Host 'Enter zum Beenden'; exit 1 }
Write-Host "Fingerabdruck: $kh"
Set-Clipboard -Value $kh
Write-Host 'In der Zwischenablage: ABO_KNOWN_HOSTS (Fingerabdruck des Servers).' -ForegroundColor Yellow
Write-Host 'In GitHub: Name = ABO_KNOWN_HOSTS, Wert = mit Strg+V einfügen, speichern.'
Read-Host 'Danach Enter drücken'
Set-Clipboard -Value "$User@$Ip"
Write-Host 'In der Zwischenablage: ABO_DEPLOY_HOST (Benutzer@Server).' -ForegroundColor Yellow
Write-Host 'In GitHub: Name = ABO_DEPLOY_HOST, Wert = mit Strg+V einfügen, speichern.'
Read-Host 'Danach Enter drücken'
Set-Clipboard -Value ' '
Write-Host "`nFertig. Ab jetzt aktualisiert jeder Push auf den Branch main die Seite https://$Domain automatisch." -ForegroundColor Green
Read-Host 'Enter zum Beenden'
