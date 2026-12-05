# Tonisteiner Spiele – Abo-Landingpage, statisch, ausgeliefert von einem schlanken Caddy
FROM caddy:2-alpine
COPY site/ /usr/share/caddy/
# Das Standard-Caddyfile des Images liefert /usr/share/caddy auf Port 80 aus.
