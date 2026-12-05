# Tonisteiner Spiele – Landingpage + zentraler Konto-Dienst (Anmeldung für alle Spiele)
FROM node:24-alpine
WORKDIR /app
COPY site/ /app/site/
ENV NODE_ENV=production \
    PORT=80 \
    DATA_DIR=/data \
    SITE_DIR=/app/site \
    COOKIE_DOMAIN=tonisteiner.com
EXPOSE 80
CMD ["node", "--disable-warning=ExperimentalWarning", "/app/site/_server/server.js"]
