// Tonisteiner Spiele – zentraler Konto-Dienst (spiele.tonisteiner.com)
// Landingpage (öffentlich), Verwaltung (nur Admin), Konten mit Spiele-Freigaben.
// Die Anmeldung gilt für alle Spiele: Das Sitzungs-Cookie "tsid" wird für die ganze Domain
// (COOKIE_DOMAIN, z. B. .tonisteiner.com) gesetzt. Die Spielserver fragen intern
// GET http://abo-sale/api/me mit diesem Cookie ab und melden die Person bei sich an.
// Keine externen Abhängigkeiten: node:http, node:crypto, node:sqlite (Node >= 22.5).
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const PORT = +(process.env.PORT || 80);
const DATA_DIR = process.env.DATA_DIR || '/data';
const SITE_DIR = process.env.SITE_DIR || path.join(__dirname, '..');
const ADMIN_USER = (process.env.ADMIN_USER || 'thomas').toLowerCase();
const ADMIN_NAME = process.env.ADMIN_NAME || 'Thomas';
const COOKIE_DOMAIN = (process.env.COOKIE_DOMAIN || '').replace(/^\./, ''); // z. B. tonisteiner.com
const SESSION_DAYS = 30;
const MAX_BODY = 64 * 1024;
// Fehlermeldungen: bis zu 3 Bilder, zusammen höchstens 10 MB (als Base64 im JSON, daher größere Anfrage erlaubt)
const MAX_IMAGES = 3, MAX_IMAGE_BYTES = 10 * 1024 * 1024, MAX_REPORT_BODY = 15 * 1024 * 1024;
const IMG_DIR = path.join(DATA_DIR, 'meldungen');
// Spiele, für die ein Konto freigeschaltet werden kann (Schlüssel = SSO_GAME im jeweiligen Spielserver)
const GAMES = { erben: 'Die Erben 1980', ankick: 'Der Ankick', global: 'Global 1940' };
const DEFAULT_GAMES = 'erben,ankick,global';
// Wofür Fehler gemeldet werden können: die Spiele, die online sind
const REPORT_TARGETS = { ...GAMES };

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'meldungen'), { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'konten.db'));
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, display TEXT NOT NULL,
  pass TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0,
  must_change INTEGER NOT NULL DEFAULT 1, games TEXT NOT NULL DEFAULT '${DEFAULT_GAMES}',
  created INTEGER NOT NULL, last_login INTEGER);
CREATE TABLE IF NOT EXISTS meldungen(
  id INTEGER PRIMARY KEY, user_id INTEGER, username TEXT NOT NULL, game TEXT NOT NULL,
  text TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'neu', bilder TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created INTEGER NOT NULL, expires INTEGER NOT NULL);
`);

for (const c of ["meldungen ADD COLUMN bilder TEXT NOT NULL DEFAULT '[]'", 'meldungen ADD COLUMN updated INTEGER',
  'meldungen ADD COLUMN user_seen INTEGER NOT NULL DEFAULT 1', 'users ADD COLUMN news_seen INTEGER NOT NULL DEFAULT 0',
  'users ADD COLUMN delete_requested INTEGER', 'users ADD COLUMN birth_year INTEGER', 'users ADD COLUMN manager_id INTEGER',
  'users ADD COLUMN limit_min INTEGER', 'users ADD COLUMN mp_off INTEGER NOT NULL DEFAULT 0', 'users ADD COLUMN family_admin INTEGER NOT NULL DEFAULT 0']) { try { db.exec('ALTER TABLE ' + c); } catch {} }
db.exec(`CREATE TABLE IF NOT EXISTS einladungen(
  token TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'familie', manager_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL DEFAULT '', jahrgang INTEGER, limit_min INTEGER,
  mp_off INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, expires INTEGER NOT NULL, used_by INTEGER, used_at INTEGER, revoked INTEGER);`);
try { db.exec('ALTER TABLE users ADD COLUMN games_before TEXT'); } catch {}
// Zugang je Konto und Spiel: endet er (Spiel abgewählt, gesperrt, aus der Familie, gelöscht), werden die
// Spielstände in diesem Spiel 6 Monate später gelöscht – bei gelöschten Konten in der nächsten Nacht (sofort).
db.exec(`CREATE TABLE IF NOT EXISTS zugang(username TEXT NOT NULL, game TEXT NOT NULL, aktiv INTEGER NOT NULL DEFAULT 1,
  ended INTEGER, sofort INTEGER NOT NULL DEFAULT 0, geloescht INTEGER, PRIMARY KEY(username, game));`);
db.exec(`CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS playday(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, game TEXT NOT NULL, tag TEXT NOT NULL,
  sek INTEGER NOT NULL DEFAULT 0, zuletzt INTEGER NOT NULL, PRIMARY KEY(user_id, game, tag));`);
db.exec(`CREATE TABLE IF NOT EXISTS news(id INTEGER PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL);`);
// Adressen der Spiele für das Benutzerkonto (lokal zum Testen über GAME_URLS als JSON überschreibbar)
let GAME_URLS = { erben: 'https://erben.tonisteiner.com', ankick: 'https://ankick.tonisteiner.com', global: 'https://global-1940.tonisteiner.com' };
try { if (process.env.GAME_URLS) GAME_URLS = { ...GAME_URLS, ...JSON.parse(process.env.GAME_URLS) }; } catch {}
// Hinweise für das Konto: erledigte eigene Meldungen, die noch nicht angesehen wurden, und neue Neuigkeiten
const hinweise = u => db.prepare('SELECT COUNT(*) c FROM meldungen WHERE user_id=? AND user_seen=0').get(u.id).c
  + db.prepare('SELECT COUNT(*) c FROM news WHERE created>?').get(u.news_seen || 0).c;
const now = () => Date.now();
const genPassword = () => {
  const a = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(14), x => a[x % a.length]).join('');
};
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${h.toString('base64')}`;
}
function checkPw(pw, stored) {
  try {
    const [, s, h] = stored.split('$');
    const hh = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 32, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(hh, Buffer.from(h, 'base64'));
  } catch { return false; }
}

// ---------- Admin anlegen (einmalig) ----------
(function ensureAdmin() {
  if (db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin=1').get().c > 0) return;
  const pw = process.env.ADMIN_PASSWORD || genPassword();
  db.prepare('INSERT INTO users(username,display,pass,is_admin,must_change,created) VALUES(?,?,?,1,1,?)')
    .run(ADMIN_USER, ADMIN_NAME, hashPw(pw), now());
  if (!process.env.ADMIN_PASSWORD) {
    const f = path.join(DATA_DIR, 'admin-erstpasswort.txt');
    fs.writeFileSync(f, `Benutzer: ${ADMIN_USER}\nErst-Passwort: ${pw}\n(Wird beim ersten Login geändert. Diese Datei wird danach automatisch gelöscht.)\n`, { mode: 0o600 });
    console.log(`Admin "${ADMIN_USER}" angelegt. Erst-Passwort steht in ${f}`);
  }
})();

// ---------- Hilfen ----------
const SEC = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' };
function send(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC, ...headers });
  res.end(obj === undefined ? '' : JSON.stringify(obj));
}
function redirect(res, to) { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', ...SEC }); res.end(); }
function readBody(req, limit = MAX_BODY) {
  return new Promise((ok, fail) => {
    let size = 0; const parts = [];
    req.on('data', c => { size += c.length; if (size > limit) { fail(Object.assign(new Error('Anfrage zu groß'), { code: 413 })); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { const t = Buffer.concat(parts).toString('utf8'); ok(t ? JSON.parse(t) : {}); } catch { fail(Object.assign(new Error('ungültiges JSON'), { code: 400 })); } });
    req.on('error', fail);
  });
}
function cookies(req) {
  const o = {}; (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return o;
}
const isHttps = req => (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
const hostOf = req => String(req.headers.host || '').split(':')[0].toLowerCase();
// Für die ganze Domain nur, wenn die Seite wirklich unter dieser Domain aufgerufen wurde
const domainPart = req => COOKIE_DOMAIN && (hostOf(req) === COOKIE_DOMAIN || hostOf(req).endsWith('.' + COOKIE_DOMAIN)) ? `; Domain=${COOKIE_DOMAIN}` : '';
const sessionCookie = (req, token, maxAge) => `tsid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${domainPart(req)}${isHttps(req) ? '; Secure' : ''}`;
function currentUser(req) {
  const t = cookies(req).tsid; if (!t) return null;
  const r = db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?').get(t, now());
  return r && !r.disabled ? r : null;
}
const gameList = s => String(s || '').split(',').map(x => x.trim()).filter(x => GAMES[x]);

// ---------- Jugendschutz: Mindestalter je Spiel, Jahrgang, Tageslimit, Mehrspieler ----------
db.exec('UPDATE users SET family_admin=1 WHERE family_admin=0 AND id IN (SELECT manager_id FROM users WHERE manager_id IS NOT NULL)');
const DEFAULT_MIN_AGE = { erben: 8, ankick: 8, global: 14 };
const MAX_FAMILY_MEMBERS = 3; // plus Verwalter = 4 Konten
const INVITE_DAYS = 7;
const openInvites = mid => db.prepare("SELECT * FROM einladungen WHERE manager_id=? AND kind='familie' AND used_by IS NULL AND revoked IS NULL AND expires>? ORDER BY created").all(mid, now());
const placesUsed = mid => db.prepare('SELECT COUNT(*) c FROM users WHERE manager_id=?').get(mid).c + openInvites(mid).length;
const inviteLink = (req, token) => `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}/einladung?t=${token}`;
function startSession(req, uid) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions(token,user_id,created,expires) VALUES(?,?,?,?)').run(token, uid, now(), now() + SESSION_DAYS * 864e5);
  db.prepare('UPDATE users SET last_login=? WHERE id=?').run(now(), uid);
  return sessionCookie(req, token, SESSION_DAYS * 86400);
}
function minAges() {
  let v = {}; try { v = JSON.parse(db.prepare("SELECT v FROM settings WHERE k='min_age'").get()?.v || '{}'); } catch {}
  const o = {}; for (const g of Object.keys(GAMES)) o[g] = Number.isInteger(v[g]) ? v[g] : DEFAULT_MIN_AGE[g] || 0; return o;
}
const thisYear = () => +new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Vienna' }).slice(0, 4);
const tagVienna = t => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Vienna' });
// Nur das Geburtsjahr ist bekannt: gerechnet wird vorsichtig mit dem Alter, das sicher erreicht ist
// (Jahrgang 2012 gilt 2026 als 13 und ab 1. Jänner 2027 als 14).
const ageOf = u => u.birth_year ? thisYear() - u.birth_year - 1 : null;
const todaySec = uid => db.prepare('SELECT COALESCE(SUM(sek),0) s FROM playday WHERE user_id=? AND tag=?').get(uid, tagVienna(now())).s;
function jugend(u) {
  const granted = gameList(u.games), gesperrt = {}, mins = minAges();
  let limit = null;
  if (!u.is_admin) {
    const age = ageOf(u);
    for (const g of granted) {
      if (age === null && u.manager_id) gesperrt[g] = { grund: 'jahrgang' };
      else if (age !== null && age < mins[g]) gesperrt[g] = { grund: 'alter', ab: mins[g], frei: u.birth_year + mins[g] + 1 };
    }
    if (u.limit_min) {
      const heute = todaySec(u.id), rest = Math.max(0, u.limit_min * 60 - heute);
      limit = { min: u.limit_min, heute, rest };
      if (rest <= 0) for (const g of granted) if (!gesperrt[g]) gesperrt[g] = { grund: 'limit', min: u.limit_min };
    }
  }
  return { games: granted.filter(g => !gesperrt[g]), gesperrt, limit, mpAus: !u.is_admin && !!u.mp_off, jahrgang: u.birth_year || null, alter: ageOf(u) };
}

// ---------- Aufbewahrung: Spielstände 6 Monate nach Ende des Zugangs löschen ----------
const FRIST_MONATE = 6;
const TEST_FRIST_MS = +process.env.LOESCH_FRIST_MS || 0; // nur zum Testen: Frist in Millisekunden statt Monaten
const faelligAm = ended => { if (TEST_FRIST_MS) return ended + TEST_FRIST_MS; const d = new Date(ended); d.setMonth(d.getMonth() + FRIST_MONATE); return d.getTime(); };
function syncZugang() {
  const t = now(), users = db.prepare('SELECT username, games, disabled FROM users').all();
  const getZ = db.prepare('SELECT * FROM zugang WHERE username=? AND game=?');
  const on = db.prepare('INSERT INTO zugang(username,game,aktiv) VALUES(?,?,1) ON CONFLICT(username,game) DO UPDATE SET aktiv=1, ended=NULL, sofort=0, geloescht=NULL');
  const off = db.prepare('UPDATE zugang SET aktiv=0, ended=? WHERE username=? AND game=? AND aktiv=1');
  db.exec('BEGIN');
  try {
    for (const u of users) {
      const granted = u.disabled ? [] : gameList(u.games);
      for (const g of Object.keys(GAMES)) {
        const z = getZ.get(u.username, g);
        if (granted.includes(g)) { if (!z || !z.aktiv) on.run(u.username, g); }
        else if (z && z.aktiv) off.run(t, u.username, g);
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
// gelöschtes Konto: Spielstände in allen Spielen in der nächsten Nacht löschen
function zugangSofortLoeschen(username) {
  const t = now();
  for (const g of Object.keys(GAMES)) db.prepare(`INSERT INTO zugang(username,game,aktiv,ended,sofort) VALUES(?,?,0,?,1)
    ON CONFLICT(username,game) DO UPDATE SET aktiv=0, ended=COALESCE(ended,excluded.ended), sofort=1, geloescht=NULL`).run(username, g, t);
}
const loeschInfo = username => db.prepare('SELECT game, ended, sofort, geloescht FROM zugang WHERE username=? AND aktiv=0').all(username)
  .map(z => ({ game: z.game, ended: z.ended, am: z.sofort ? null : faelligAm(z.ended), geloescht: z.geloescht }));
try { syncZugang(); } catch (e) { console.error('Zugang abgleichen:', e.message); }
setInterval(() => { try { syncZugang(); } catch (e) { console.error('Zugang abgleichen:', e.message); } }, 10 * 60 * 1000).unref();
const pub = u => ({ id: u.id, username: u.username, display: u.display, admin: !!u.is_admin, mustChange: !!u.must_change, ...jugend(u) });
const pubPlus = u => ({ ...pub(u), hinweise: u.must_change ? 0 : hinweise(u) });
const validUser = s => typeof s === 'string' && /^[a-z0-9._-]{3,24}$/.test(s);
const validPw = s => typeof s === 'string' && s.length >= 8 && s.length <= 200;

// offene Sicherheitsfragen der Fehlermeldungen (Token -> Antwort), nur im Speicher
const questions = new Map();

// einfacher Schutz gegen Passwort-Raten
const fails = new Map();
const tooMany = ip => { const f = fails.get(ip); return f && f.n >= 10 && now() - f.t < 10 * 60e3; };
const noteFail = ip => { const f = fails.get(ip); if (!f || now() - f.t > 10 * 60e3) fails.set(ip, { n: 1, t: now() }); else f.n++; };

// ---------- API ----------
async function api(req, res, url) {
  const m = req.method, p = url.pathname;
  // ---------- intern: nur aus dem Docker-Netz (über Caddy kommt immer X-Forwarded-For mit) ----------
  if (p.startsWith('/api/intern/')) {
    if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) return send(res, 404, { error: 'Unbekannt' });
    const spiel = url.searchParams.get('spiel');
    if (!GAMES[spiel]) return send(res, 400, { error: 'Unbekanntes Spiel' });
    if (p === '/api/intern/loeschen' && m === 'GET') {
      try { syncZugang(); } catch {}
      const rows = db.prepare('SELECT username, ended, sofort FROM zugang WHERE game=? AND aktiv=0 AND geloescht IS NULL').all(spiel)
        .filter(z => z.sofort || faelligAm(z.ended) <= now()).map(z => ({ username: z.username, sofort: !!z.sofort }));
      return send(res, 200, { faellig: rows });
    }
    if (p === '/api/intern/geloescht' && m === 'POST') {
      const b = await readBody(req), names = Array.isArray(b.usernames) ? b.usernames.map(String).slice(0, 1000) : [];
      const st = db.prepare('UPDATE zugang SET geloescht=? WHERE game=? AND username=? AND aktiv=0');
      for (const n of names) st.run(now(), spiel, n);
      return send(res, 200, { ok: true, anzahl: names.length });
    }
    return send(res, 404, { error: 'Unbekannt' });
  }
  if (m !== 'GET') { // CSRF-Schutz: nur von der eigenen Seite, nur JSON
    const o = req.headers.origin;
    if (o && new URL(o).host !== req.headers.host) return send(res, 403, { error: 'Fremde Herkunft' });
    if (!(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'JSON erwartet' });
  }
  if (p === '/api/login' && m === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Versuche – bitte 10 Minuten warten.' });
    const b = await readBody(req);
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(String(b.username || '').trim().toLowerCase());
    if (!u || !checkPw(String(b.password || ''), u.pass)) { noteFail(ip); return send(res, 401, { error: 'Benutzername oder Passwort falsch.' }); }
    if (u.disabled) return send(res, 403, { error: 'Dieser Zugang ist gesperrt.' });
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions(token,user_id,created,expires) VALUES(?,?,?,?)').run(token, u.id, now(), now() + SESSION_DAYS * 864e5);
    db.prepare('UPDATE users SET last_login=? WHERE id=?').run(now(), u.id);
    db.prepare('DELETE FROM sessions WHERE expires<?').run(now());
    fails.delete(ip);
    return send(res, 200, { user: pub(u) }, { 'Set-Cookie': sessionCookie(req, token, SESSION_DAYS * 86400) });
  }
  if (p === '/api/logout' && m === 'POST') {
    const t = cookies(req).tsid; if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(t);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }
  if (p === '/api/spiele' && m === 'GET') return send(res, 200, { games: GAMES, alter: minAges() });
  // ---------- Einladungen (öffentlich über den Link) ----------
  const em = p.match(/^\/api\/einladung\/([A-Za-z0-9_-]{20,64})(\/annehmen)?$/);
  if (em) {
    const inv = db.prepare('SELECT * FROM einladungen WHERE token=?').get(em[1]);
    const mgr = inv && db.prepare('SELECT * FROM users WHERE id=?').get(inv.manager_id);
    const target = inv && inv.user_id ? db.prepare('SELECT * FROM users WHERE id=?').get(inv.user_id) : null;
    const gone = !inv || !mgr || inv.revoked || (inv.kind === 'reset' && (!target || target.manager_id !== mgr.id));
    if (gone) return send(res, 404, { error: 'Diese Einladung gibt es nicht (mehr). Bitte um einen neuen Link bitten.' });
    if (inv.used_by) return send(res, 410, { error: 'Dieser Link wurde schon verwendet.', benutzt: true });
    if (inv.expires < now()) return send(res, 410, { error: 'Dieser Link ist abgelaufen. Bitte um einen neuen Link bitten.' });
    if (!em[2] && m === 'GET') {
      const cu = currentUser(req);
      return send(res, 200, { art: inv.kind, von: mgr.display, name: inv.name, gueltigBis: inv.expires,
        benutzer: target ? target.username : null, angemeldet: cu ? { username: cu.username, display: cu.display } : null });
    }
    if (em[2] && m === 'POST') {
      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (tooMany(ip)) return send(res, 429, { error: 'Zu viele Versuche – bitte 10 Minuten warten.' });
      const b = await readBody(req), t = now();
      const done = uid => db.prepare('UPDATE einladungen SET used_by=?, used_at=? WHERE token=?').run(uid, t, inv.token);
      if (inv.kind === 'reset') {
        if (!validPw(b.password)) return send(res, 400, { error: 'Das Passwort braucht mindestens 8 Zeichen.' });
        db.prepare('UPDATE users SET pass=?, must_change=0 WHERE id=?').run(hashPw(b.password), target.id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
        done(target.id);
        return send(res, 200, { ok: true, user: pub(db.prepare('SELECT * FROM users WHERE id=?').get(target.id)) }, { 'Set-Cookie': startSession(req, target.id) });
      }
      if (db.prepare('SELECT COUNT(*) c FROM users WHERE manager_id=?').get(mgr.id).c >= MAX_FAMILY_MEMBERS) return send(res, 409, { error: 'Die Familie ist schon voll.' });
      const settings = uid => {
        db.prepare('UPDATE users SET manager_id=?, limit_min=?, mp_off=? WHERE id=?').run(mgr.id, inv.limit_min, inv.mp_off, uid);
        if (inv.jahrgang) db.prepare('UPDATE users SET birth_year=? WHERE id=?').run(inv.jahrgang, uid);
      };
      if (b.bestehend) { // vorhandenes Konto in die Familie holen (angemeldet oder mit Benutzername und Passwort)
        let x = currentUser(req), cookie = null;
        if (!x || b.username) {
          x = db.prepare('SELECT * FROM users WHERE username=?').get(String(b.username || '').trim().toLowerCase());
          if (!x || !checkPw(String(b.password || ''), x.pass)) { noteFail(ip); return send(res, 401, { error: 'Benutzername oder Passwort falsch.' }); }
          if (x.disabled) return send(res, 403, { error: 'Dieser Zugang ist gesperrt.' });
          cookie = startSession(req, x.id);
        }
        if (x.id === mgr.id) return send(res, 400, { error: 'Das ist Ihr eigener Familien-Admin-Zugang.' });
        if (x.is_admin || x.family_admin) return send(res, 400, { error: 'Dieser Zugang verwaltet selbst Zugänge oder eine Familie und kann nicht Mitglied werden.' });
        if (x.manager_id) return send(res, 400, { error: 'Dieser Zugang gehört schon zu einer Familie.' });
        const union = [...new Set([...gameList(x.games), ...gameList(mgr.games)])].join(',');
        db.prepare('UPDATE users SET games_before=?, games=? WHERE id=?').run(x.games, union, x.id);
        settings(x.id); done(x.id);
        return send(res, 200, { ok: true, user: pub(db.prepare('SELECT * FROM users WHERE id=?').get(x.id)) }, cookie ? { 'Set-Cookie': cookie } : {});
      }
      const username = String(b.username || '').trim().toLowerCase();
      const display = String(b.display || inv.name || '').trim().replace(/\s+/g, ' ').slice(0, 40) || username;
      if (!validUser(username)) return send(res, 400, { error: 'Benutzername: 3–24 Zeichen, nur a–z, 0–9, Punkt, Minus, Unterstrich.' });
      if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) return send(res, 409, { error: 'Diesen Benutzernamen gibt es schon. Bitte einen anderen wählen.' });
      if (db.prepare('SELECT 1 FROM zugang WHERE username=? AND sofort=1 AND geloescht IS NULL').get(username)) return send(res, 409, { error: 'Dieser Benutzername gehörte einem gelöschten Konto und wird gerade aufgeräumt. Bitte morgen erneut oder einen anderen wählen.' });
      if (!validPw(b.password)) return send(res, 400, { error: 'Das Passwort braucht mindestens 8 Zeichen.' });
      const r = db.prepare('INSERT INTO users(username,display,pass,is_admin,must_change,games,created,games_before) VALUES(?,?,?,0,0,?,?,\'\')')
        .run(username, display, hashPw(b.password), gameList(mgr.games).join(','), t);
      const uid = Number(r.lastInsertRowid); settings(uid); done(uid);
      return send(res, 200, { ok: true, user: pub(db.prepare('SELECT * FROM users WHERE id=?').get(uid)) }, { 'Set-Cookie': startSession(req, uid) });
    }
    return send(res, 405, { error: 'Nicht erlaubt' });
  }

  const u = currentUser(req);
  if (!u) return send(res, 401, { error: 'Bitte anmelden.' });

  if (p === '/api/me' && m === 'GET') {
    // Ein Spiel meldet beim Prüfen die heutige Spielzeit dieser Person in diesem Spiel (für das Tageslimit)
    const sg = url.searchParams.get('spiel'), hs = Math.floor(+url.searchParams.get('heute'));
    if (GAMES[sg] && hs >= 0 && hs <= 86400) db.prepare(`INSERT INTO playday(user_id,game,tag,sek,zuletzt) VALUES(?,?,?,?,?)
      ON CONFLICT(user_id,game,tag) DO UPDATE SET sek=MAX(sek,excluded.sek), zuletzt=CASE WHEN excluded.sek>sek THEN excluded.zuletzt ELSE zuletzt END`).run(u.id, sg, tagVienna(now()), hs, now());
    return send(res, 200, { user: url.searchParams.has('mehr') ? pubPlus(u) : pub(u) });
  }
  if (p === '/api/password' && m === 'POST') {
    const b = await readBody(req);
    if (!checkPw(String(b.old || ''), u.pass)) return send(res, 400, { error: 'Das bisherige Passwort stimmt nicht.' });
    if (!validPw(b.new)) return send(res, 400, { error: 'Das neue Passwort braucht mindestens 8 Zeichen.' });
    if (b.new === b.old) return send(res, 400, { error: 'Bitte ein anderes Passwort als bisher wählen.' });
    db.prepare('UPDATE users SET pass=?, must_change=0 WHERE id=?').run(hashPw(b.new), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(u.id, cookies(req).tsid);
    if (u.is_admin) { try { fs.unlinkSync(path.join(DATA_DIR, 'admin-erstpasswort.txt')); } catch {} }
    return send(res, 200, { ok: true });
  }
  if (u.must_change) return send(res, 403, { error: 'Bitte zuerst ein eigenes Passwort festlegen.', mustChange: true });

  // ---------- Benutzerkonto ----------
  if (p === '/api/konto' && m === 'GET') {
    const meld = db.prepare('SELECT id,game,text,created,status,updated,user_seen seen,bilder FROM meldungen WHERE user_id=? ORDER BY created DESC LIMIT 200').all(u.id)
      .map(r => { let n = []; try { n = JSON.parse(r.bilder); } catch {} return { id: r.id, game: r.game, text: r.text, created: r.created, status: r.status, updated: r.updated, neu: !r.seen, bilder: n }; });
    const news = db.prepare('SELECT id,title,text,created FROM news ORDER BY created DESC LIMIT 20').all().map(n => ({ ...n, neu: n.created > (u.news_seen || 0) }));
    const sitzungen = db.prepare('SELECT COUNT(*) c FROM sessions WHERE user_id=? AND expires>?').get(u.id, now()).c;
    const mgr = u.manager_id ? db.prepare('SELECT display FROM users WHERE id=?').get(u.manager_id) : null;
    const nMem = db.prepare('SELECT COUNT(*) c FROM users WHERE manager_id=?').get(u.id).c;
    return send(res, 200, { user: { ...pubPlus(u), created: u.created, lastLogin: u.last_login, deleteRequested: u.delete_requested || null, sitzungen,
      granted: gameList(u.games), verwalter: mgr ? mgr.display : null, familie: nMem, familienAdmin: !!u.family_admin, loeschung: loeschInfo(u.username) }, alterGrenzen: minAges(),
      games: GAMES, gameUrls: GAME_URLS, ziele: REPORT_TARGETS, meldungen: meld, news });
  }

  // ---------- Familie (Verwalter sieht und regelt Jahrgang, Tageslimit, Mehrspieler seiner Mitglieder) ----------
  const famRow = x => {
    const j = jugend(x), adult = j.alter !== null && j.alter >= 18 || (j.alter === null && !x.manager_id), t7 = tagVienna(now() - 6 * 864e5);
    const o = { id: x.id, username: x.username, display: x.display, lastLogin: x.last_login, jahrgang: j.jahrgang, alter: j.alter, erwachsen: adult,
      games: gameList(x.games), gesperrt: j.gesperrt, limit: x.limit_min || null, mpAus: !!x.mp_off };
    if (!adult) { // Spielzeit nur bei Minderjährigen
      const t = tagVienna(now());
      o.heute = db.prepare('SELECT COALESCE(SUM(sek),0) s FROM playday WHERE user_id=? AND tag=?').get(x.id, t).s;
      o.woche = db.prepare('SELECT COALESCE(SUM(sek),0) s FROM playday WHERE user_id=? AND tag>=?').get(x.id, t7).s;
      o.zuletzt = db.prepare('SELECT MAX(zuletzt) z FROM playday WHERE user_id=?').get(x.id).z || null;
      o.proSpiel = Object.fromEntries(db.prepare('SELECT game, SUM(sek) s FROM playday WHERE user_id=? AND tag>=? GROUP BY game').all(x.id, t7).map(r => [r.game, r.s]));
    }
    return o;
  };
  if (p === '/api/konto/familie' && m === 'GET') {
    if (!u.family_admin) return send(res, 403, { error: 'Kein Familien-Abo.' });
    const mem = db.prepare('SELECT * FROM users WHERE manager_id=? ORDER BY display').all(u.id);
    const inv = openInvites(u.id).map(i => ({ token: i.token, name: i.name, created: i.created, expires: i.expires, link: inviteLink(req, i.token) }));
    return send(res, 200, { mitglieder: mem.map(famRow), einladungen: inv, max: MAX_FAMILY_MEMBERS, alter: minAges(), games: GAMES });
  }
  if (p === '/api/konto/familie/einladen' && m === 'POST') {
    if (!u.family_admin) return send(res, 403, { error: 'Kein Familien-Abo.' });
    if (placesUsed(u.id) >= MAX_FAMILY_MEMBERS) return send(res, 409, { error: 'Alle 3 Plätze sind belegt (Mitglieder und offene Einladungen).' });
    if (db.prepare('SELECT COUNT(*) c FROM einladungen WHERE manager_id=? AND created>?').get(u.id, now() - 864e5).c >= 10) return send(res, 429, { error: 'Heute wurden schon 10 Links erzeugt. Bitte morgen wieder.' });
    const b = await readBody(req), name = String(b.name || '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 40) return send(res, 400, { error: 'Bitte einen Namen mit 2 bis 40 Zeichen eingeben.' });
    const y = b.jahrgang === null || b.jahrgang === '' || b.jahrgang === undefined ? null : +b.jahrgang;
    if (y !== null && (!Number.isInteger(y) || y < thisYear() - 110 || y > thisYear())) return send(res, 400, { error: 'Bitte einen gültigen Jahrgang wählen.' });
    const l = b.limit === null || b.limit === '' || b.limit === undefined ? null : +b.limit;
    if (l !== null && !(Number.isInteger(l) && l >= 15 && l <= 600)) return send(res, 400, { error: 'Tageslimit: 15 bis 600 Minuten oder kein Limit.' });
    const token = crypto.randomBytes(24).toString('base64url'), t = now();
    db.prepare('INSERT INTO einladungen(token,kind,manager_id,name,jahrgang,limit_min,mp_off,created,expires) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(token, 'familie', u.id, name, y, l, b.mpAus ? 1 : 0, t, t + INVITE_DAYS * 864e5);
    return send(res, 200, { ok: true, token, name, expires: t + INVITE_DAYS * 864e5, link: inviteLink(req, token) });
  }
  const ezm = p.match(/^\/api\/konto\/familie\/einladung\/([A-Za-z0-9_-]{20,64})\/zurueck$/);
  if (ezm && m === 'POST') {
    db.prepare('UPDATE einladungen SET revoked=? WHERE token=? AND manager_id=? AND used_by IS NULL').run(now(), ezm[1], u.id);
    return send(res, 200, { ok: true });
  }
  const fam2 = p.match(/^\/api\/konto\/familie\/(\d+)\/(entfernen|passwort)$/);
  if (fam2 && m === 'POST') {
    const x = db.prepare('SELECT * FROM users WHERE id=? AND manager_id=?').get(+fam2[1], u.id);
    if (!x) return send(res, 404, { error: 'Dieses Mitglied gehört nicht zu Ihrer Familie.' });
    const b = await readBody(req);
    if (fam2[2] === 'passwort') { // Link zum Festlegen eines neuen Passworts
      db.prepare("UPDATE einladungen SET revoked=? WHERE kind='reset' AND user_id=? AND used_by IS NULL").run(now(), x.id);
      const token = crypto.randomBytes(24).toString('base64url'), t = now();
      db.prepare('INSERT INTO einladungen(token,kind,manager_id,user_id,name,created,expires) VALUES(?,?,?,?,?,?,?)').run(token, 'reset', u.id, x.id, x.display, t, t + 2 * 864e5);
      return send(res, 200, { ok: true, link: inviteLink(req, token), expires: t + 2 * 864e5, name: x.display });
    }
    if (!checkPw(String(b.password || ''), u.pass)) return send(res, 400, { error: 'Ihr Passwort stimmt nicht.' });
    // Konto bleibt bestehen; Spiele wie vor dem Familien-Abo (neu angelegte Konten: keine)
    db.prepare('UPDATE users SET manager_id=NULL, limit_min=NULL, mp_off=0, games=COALESCE(games_before, games), games_before=NULL WHERE id=?').run(x.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(x.id);
    return send(res, 200, { ok: true });
  }
  const fmm = p.match(/^\/api\/konto\/familie\/(\d+)$/);
  if (fmm && m === 'POST') {
    const x = db.prepare('SELECT * FROM users WHERE id=? AND manager_id=?').get(+fmm[1], u.id);
    if (!x) return send(res, 404, { error: 'Dieses Mitglied gehört nicht zu Ihrer Familie.' });
    const b = await readBody(req);
    if ('jahrgang' in b) {
      const y = +b.jahrgang;
      if (!Number.isInteger(y) || y < thisYear() - 110 || y > thisYear()) return send(res, 400, { error: 'Bitte einen gültigen Jahrgang wählen.' });
      db.prepare('UPDATE users SET birth_year=? WHERE id=?').run(y, x.id);
    }
    if ('limit' in b) {
      const l = b.limit === null || b.limit === '' ? null : +b.limit;
      if (l !== null && !(Number.isInteger(l) && l >= 15 && l <= 600)) return send(res, 400, { error: 'Tageslimit: 15 bis 600 Minuten oder kein Limit.' });
      db.prepare('UPDATE users SET limit_min=? WHERE id=?').run(l, x.id);
    }
    if ('mpAus' in b) db.prepare('UPDATE users SET mp_off=? WHERE id=?').run(b.mpAus ? 1 : 0, x.id);
    return send(res, 200, { ok: true, mitglied: famRow(db.prepare('SELECT * FROM users WHERE id=?').get(x.id)) });
  }
  if (p === '/api/konto/jahrgang' && m === 'POST') { // eigener Jahrgang, nur für Konten ohne Familienverwalter
    if (u.manager_id) return send(res, 403, { error: 'Den Jahrgang trägt der Verwalter Ihres Familien-Abos ein.' });
    const y = +(await readBody(req)).jahrgang;
    if (!Number.isInteger(y) || y < thisYear() - 110 || y > thisYear() - 18) return send(res, 400, { error: 'Konten ohne Familien-Abo sind für Volljährige. Bitte einen gültigen Jahrgang wählen.' });
    db.prepare('UPDATE users SET birth_year=? WHERE id=?').run(y, u.id);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/konto/gelesen' && m === 'POST') {
    db.prepare('UPDATE meldungen SET user_seen=1 WHERE user_id=?').run(u.id);
    db.prepare('UPDATE users SET news_seen=? WHERE id=?').run(now(), u.id);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/konto/name' && m === 'POST') {
    const b = await readBody(req), display = String(b.display || '').trim().replace(/\s+/g, ' ');
    if (display.length < 2 || display.length > 40) return send(res, 400, { error: 'Der Anzeigename braucht 2 bis 40 Zeichen.' });
    db.prepare('UPDATE users SET display=? WHERE id=?').run(display, u.id);
    return send(res, 200, { ok: true, display });
  }
  if (p === '/api/konto/ueberall-abmelden' && m === 'POST') {
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }
  if (p === '/api/konto/loeschen' && m === 'POST') {
    const b = await readBody(req);
    if (b.zurueck) { db.prepare('UPDATE users SET delete_requested=NULL WHERE id=?').run(u.id); return send(res, 200, { ok: true, deleteRequested: null }); }
    if (u.is_admin) return send(res, 400, { error: 'Das Admin-Konto kann hier nicht gelöscht werden.' });
    if (!checkPw(String(b.password || ''), u.pass)) return send(res, 400, { error: 'Das Passwort stimmt nicht.' });
    const t = now(); db.prepare('UPDATE users SET delete_requested=? WHERE id=?').run(t, u.id);
    return send(res, 200, { ok: true, deleteRequested: t });
  }
  const kb = p.match(/^\/api\/konto\/bild\/(\d+)-([1-3])\.(jpg|png|webp|gif)$/);
  if (kb && m === 'GET') { // eigene Bilder zu eigenen Meldungen
    const r = db.prepare('SELECT bilder FROM meldungen WHERE id=? AND user_id=?').get(+kb[1], u.id);
    const name = `${kb[1]}-${kb[2]}.${kb[3]}`;
    let ok = false; try { ok = !!r && JSON.parse(r.bilder).includes(name); } catch {}
    const f = path.join(IMG_DIR, name);
    if (!ok || !fs.existsSync(f)) return send(res, 404, { error: 'Bild nicht gefunden.' });
    res.writeHead(200, { 'Content-Type': { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[kb[3]], 'Cache-Control': 'private, no-store', ...SEC });
    return res.end(fs.readFileSync(f));
  }

  // ---------- Fehler melden ----------
  if (p === '/api/meldung/frage' && m === 'GET') {
    const a = 2 + crypto.randomInt(8), b = 2 + crypto.randomInt(8), token = crypto.randomBytes(16).toString('base64url');
    for (const [k, v] of questions) if (v.exp < now()) questions.delete(k);
    questions.set(token, { ans: a + b, uid: u.id, t0: now(), exp: now() + 15 * 60e3 });
    return send(res, 200, { token, frage: `Wie viel ist ${a} + ${b}?`, ziele: REPORT_TARGETS, zeit: now() });
  }
  if (p === '/api/meldungen' && m === 'POST') {
    const b = await readBody(req, MAX_REPORT_BODY);
    if (b.website) return send(res, 200, { ok: true });            // Lockfeld ausgefüllt: still verwerfen
    const q = questions.get(String(b.token || ''));
    if (!q || q.uid !== u.id || q.exp < now()) return send(res, 400, { error: 'Die Sicherheitsfrage ist abgelaufen. Bitte neu laden.', neueFrage: true });
    if (now() - q.t0 < 3000) return send(res, 400, { error: 'Das ging zu schnell. Bitte kurz prüfen und noch einmal senden.' });
    if (+b.antwort !== q.ans) { questions.delete(String(b.token)); return send(res, 400, { error: 'Die Antwort auf die Sicherheitsfrage stimmt nicht.', neueFrage: true }); }
    const game = String(b.game || ''), text = String(b.text || '').trim();
    if (!REPORT_TARGETS[game]) return send(res, 400, { error: 'Bitte das Spiel auswählen.' });
    if (text.length < 10) return send(res, 400, { error: 'Bitte beschreiben Sie kurz, was geschehen ist (mindestens 10 Zeichen).' });
    if (text.length > 1000) return send(res, 400, { error: 'Bitte höchstens 1000 Zeichen.' });
    const recent = db.prepare('SELECT COUNT(*) c FROM meldungen WHERE user_id=? AND created>?').get(u.id, now() - 3600e3).c;
    if (recent >= 5) return send(res, 429, { error: 'Sie haben in der letzten Stunde schon 5 Meldungen geschickt. Bitte später wieder.' });
    // Bilder prüfen: höchstens 3, zusammen höchstens 10 MB, nur echte JPEG/PNG/WebP/GIF (am Dateianfang erkannt)
    const imgs = Array.isArray(b.bilder) ? b.bilder : [];
    if (imgs.length > MAX_IMAGES) return send(res, 400, { error: 'Bitte höchstens 3 Bilder anhängen.' });
    const bufs = [];
    for (const x of imgs) {
      let buf; try { buf = Buffer.from(String(x && x.data || ''), 'base64'); } catch { buf = Buffer.alloc(0); }
      const ext = buf.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'jpg'
        : buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'png'
        : buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP' ? 'webp'
        : buf.subarray(0, 4).toString('latin1') === 'GIF8' ? 'gif' : null;
      if (!ext) return send(res, 400, { error: 'Bitte nur Bilder anhängen (JPG, PNG, WebP oder GIF).' });
      bufs.push({ buf, ext });
    }
    if (bufs.reduce((n, x) => n + x.buf.length, 0) > MAX_IMAGE_BYTES) return send(res, 400, { error: 'Die Bilder sind zusammen größer als 10 MB.' });
    questions.delete(String(b.token));
    const t = now();
    const r = db.prepare('INSERT INTO meldungen(user_id,username,game,text,created) VALUES(?,?,?,?,?)').run(u.id, u.username, game, text, t);
    const id = Number(r.lastInsertRowid), names = [];
    bufs.forEach((x, i) => { const n = `${id}-${i + 1}.${x.ext}`; fs.writeFileSync(path.join(IMG_DIR, n), x.buf); names.push(n); });
    if (names.length) db.prepare('UPDATE meldungen SET bilder=? WHERE id=?').run(JSON.stringify(names), id);
    return send(res, 200, { ok: true, id, created: t, bilder: names.length });
  }

  // ---------- Verwaltung (nur Admin) ----------
  if (p.startsWith('/api/admin/')) {
    if (!u.is_admin) return send(res, 403, { error: 'Nur für den Administrator.' });
    if (p === '/api/admin/users' && m === 'GET') {
      const users = db.prepare(`SELECT id,username,display,is_admin admin,disabled,must_change mustChange,games,created,last_login lastLogin,delete_requested deleteRequested,
        birth_year jahrgang, manager_id manager, limit_min limitMin, mp_off mpAus, family_admin familyAdmin
        FROM users ORDER BY is_admin DESC, username`).all().map(x => ({ ...x, games: gameList(x.games) }));
      return send(res, 200, { users, games: GAMES, alter: minAges() });
    }
    if (p === '/api/admin/users' && m === 'POST') {
      const b = await readBody(req);
      const username = String(b.username || '').trim().toLowerCase();
      const display = String(b.display || '').trim().slice(0, 40) || username;
      const games = Array.isArray(b.games) ? b.games.filter(g => GAMES[g]).join(',') : DEFAULT_GAMES;
      if (!validUser(username)) return send(res, 400, { error: 'Benutzername: 3–24 Zeichen, nur a–z, 0–9, Punkt, Minus, Unterstrich.' });
      if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) return send(res, 409, { error: 'Diesen Benutzernamen gibt es schon.' });
      if (db.prepare('SELECT 1 FROM zugang WHERE username=? AND sofort=1 AND geloescht IS NULL').get(username)) return send(res, 409, { error: 'Dieser Benutzername gehörte einem gelöschten Konto und wird gerade aufgeräumt. Bitte morgen erneut oder einen anderen wählen.' });
      const pw = genPassword();
      db.prepare('INSERT INTO users(username,display,pass,is_admin,must_change,games,created,family_admin) VALUES(?,?,?,?,1,?,?,?)').run(username, display, hashPw(pw), b.admin ? 1 : 0, games, now(), b.familie ? 1 : 0);
      return send(res, 200, { username, display, password: pw, familie: !!b.familie });
    }
    if (p === '/api/admin/loeschungen' && m === 'GET') {
      try { syncZugang(); } catch {}
      const rows = db.prepare('SELECT username, game, ended, sofort, geloescht FROM zugang WHERE aktiv=0 ORDER BY geloescht IS NOT NULL, ended DESC LIMIT 500').all()
        .map(z => ({ ...z, sofort: !!z.sofort, am: z.sofort ? null : faelligAm(z.ended), konto: !!db.prepare('SELECT 1 FROM users WHERE username=?').get(z.username) }));
      return send(res, 200, { loeschungen: rows, games: GAMES });
    }
    if (p === '/api/admin/alter' && m === 'GET') return send(res, 200, { alter: minAges(), games: GAMES });
    if (p === '/api/admin/alter' && m === 'POST') {
      const b = await readBody(req), o = {};
      for (const g of Object.keys(GAMES)) { const v = +b[g]; if (!Number.isInteger(v) || v < 0 || v > 18) return send(res, 400, { error: 'Mindestalter: 0 bis 18 Jahre.' }); o[g] = v; }
      db.prepare("INSERT INTO settings(k,v) VALUES('min_age',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify(o));
      return send(res, 200, { ok: true, alter: o });
    }
    const jm = p.match(/^\/api\/admin\/users\/(\d+)\/jugend$/);
    if (jm && m === 'POST') {
      const x = db.prepare('SELECT * FROM users WHERE id=?').get(+jm[1]); if (!x) return send(res, 404, { error: 'Unbekannter Zugang.' });
      const b = await readBody(req);
      if ('jahrgang' in b) {
        const y = b.jahrgang === null || b.jahrgang === '' ? null : +b.jahrgang;
        if (y !== null && (!Number.isInteger(y) || y < thisYear() - 110 || y > thisYear())) return send(res, 400, { error: 'Bitte einen gültigen Jahrgang.' });
        db.prepare('UPDATE users SET birth_year=? WHERE id=?').run(y, x.id);
      }
      if ('manager' in b) {
        const mid = b.manager === null || b.manager === '' ? null : +b.manager;
        if (mid !== null) {
          const mg = db.prepare('SELECT * FROM users WHERE id=?').get(mid);
          if (!mg || mid === x.id) return send(res, 400, { error: 'Ungültiger Verwalter.' });
          if (!mg.family_admin) return send(res, 400, { error: `${mg.display} hat kein Familien-Abo.` });
          if (x.family_admin) return send(res, 400, { error: `${x.display} ist selbst Familien-Admin.` });
          if (mg.manager_id) return send(res, 400, { error: `${mg.display} ist selbst Mitglied einer Familie und kann keine verwalten.` });
          if (db.prepare('SELECT COUNT(*) c FROM users WHERE manager_id=?').get(x.id).c) return send(res, 400, { error: `${x.display} verwaltet selbst eine Familie.` });
          if (db.prepare('SELECT COUNT(*) c FROM users WHERE manager_id=? AND id<>?').get(mid, x.id).c + openInvites(mid).length >= MAX_FAMILY_MEMBERS) return send(res, 400, { error: `Die Familie von ${mg.display} ist schon voll (höchstens ${MAX_FAMILY_MEMBERS + 1} Konten).` });
        }
        db.prepare('UPDATE users SET manager_id=? WHERE id=?').run(mid, x.id);
      }
      if ('familyAdmin' in b) {
        if (b.familyAdmin) {
          if (x.manager_id) return send(res, 400, { error: `${x.display} ist Mitglied einer Familie und kann keine verwalten.` });
          db.prepare('UPDATE users SET family_admin=1 WHERE id=?').run(x.id);
        } else {
          if (db.prepare('SELECT COUNT(*) c FROM users WHERE manager_id=?').get(x.id).c) return send(res, 400, { error: `${x.display} hat noch Familienmitglieder. Bitte diese zuerst aus der Familie nehmen.` });
          db.prepare('UPDATE users SET family_admin=0 WHERE id=?').run(x.id);
        }
      }
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/news' && m === 'GET') return send(res, 200, { news: db.prepare('SELECT id,title,text,created FROM news ORDER BY created DESC LIMIT 100').all() });
    if (p === '/api/admin/news' && m === 'POST') {
      const b = await readBody(req), title = String(b.title || '').trim(), text = String(b.text || '').trim();
      if (title.length < 3 || title.length > 80) return send(res, 400, { error: 'Titel: 3 bis 80 Zeichen.' });
      if (text.length < 3 || text.length > 1000) return send(res, 400, { error: 'Text: 3 bis 1000 Zeichen.' });
      const r = db.prepare('INSERT INTO news(title,text,created) VALUES(?,?,?)').run(title, text, now());
      return send(res, 200, { ok: true, id: Number(r.lastInsertRowid) });
    }
    const nm = p.match(/^\/api\/admin\/news\/(\d+)\/delete$/);
    if (nm && m === 'POST') { db.prepare('DELETE FROM news WHERE id=?').run(+nm[1]); return send(res, 200, { ok: true }); }
    if (p === '/api/admin/meldungen' && m === 'GET') {
      const rows = db.prepare('SELECT id,username,game,text,created,status,bilder FROM meldungen ORDER BY status=\'neu\' DESC, created DESC LIMIT 500').all();
      return send(res, 200, { meldungen: rows, ziele: { ...REPORT_TARGETS, seite: 'Abo-Seite oder Anmeldung' } }); // alter Eintrag bleibt lesbar
    }
    const bm = p.match(/^\/api\/admin\/meldungen\/bild\/(\d+-[1-3]\.(jpg|png|webp|gif))$/);
    if (bm && m === 'GET') {
      const f = path.join(IMG_DIR, bm[1]);
      if (!fs.existsSync(f)) return send(res, 404, { error: 'Bild nicht gefunden.' });
      res.writeHead(200, { 'Content-Type': { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[bm[2]], 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline', ...SEC });
      return res.end(fs.readFileSync(f));
    }
    const fm = p.match(/^\/api\/admin\/meldungen\/(\d+)\/(erledigt|offen|delete)$/);
    if (fm && m === 'POST') {
      const id = +fm[1];
      if (fm[2] === 'delete') {
        const r = db.prepare('SELECT bilder FROM meldungen WHERE id=?').get(id);
        try { for (const n of JSON.parse(r ? r.bilder : '[]')) fs.unlinkSync(path.join(IMG_DIR, path.basename(n))); } catch {}
        db.prepare('DELETE FROM meldungen WHERE id=?').run(id);
      }
      else { const st = fm[2] === 'erledigt' ? 'erledigt' : 'neu'; // die meldende Person sieht die Änderung im Konto als Hinweis
        db.prepare('UPDATE meldungen SET status=?, updated=?, user_seen=CASE WHEN status<>? THEN 0 ELSE user_seen END WHERE id=?').run(st, now(), st, id); }
      return send(res, 200, { ok: true });
    }
    const gm = p.match(/^\/api\/admin\/users\/(\d+)\/games$/);
    if (gm && m === 'POST') {
      const id = +gm[1]; if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(id)) return send(res, 404, { error: 'Unbekannter Zugang.' });
      const b = await readBody(req);
      const games = Array.isArray(b.games) ? b.games.filter(g => GAMES[g]).join(',') : '';
      db.prepare('UPDATE users SET games=? WHERE id=?').run(games, id);
      return send(res, 200, { ok: true, games: gameList(games) });
    }
    const mm = p.match(/^\/api\/admin\/users\/(\d+)\/(reset|toggle|delete|admin)$/);
    if (mm && m === 'POST') {
      const id = +mm[1], t = db.prepare('SELECT * FROM users WHERE id=?').get(id);
      if (!t) return send(res, 404, { error: 'Unbekannter Zugang.' });
      if (mm[2] === 'reset') {
        const pw = genPassword();
        db.prepare('UPDATE users SET pass=?, must_change=1 WHERE id=?').run(hashPw(pw), id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
        return send(res, 200, { username: t.username, password: pw });
      }
      if (id === u.id) return send(res, 400, { error: 'Den eigenen Zugang kannst du hier nicht sperren, löschen oder herabstufen.' });
      if (mm[2] === 'toggle') { db.prepare('UPDATE users SET disabled=1-disabled WHERE id=?').run(id); db.prepare('DELETE FROM sessions WHERE user_id=?').run(id); return send(res, 200, { ok: true }); }
      if (mm[2] === 'admin') { db.prepare('UPDATE users SET is_admin=1-is_admin WHERE id=?').run(id); return send(res, 200, { ok: true }); }
      if (mm[2] === 'delete') { const du = db.prepare('SELECT username FROM users WHERE id=?').get(id); if (du) zugangSofortLoeschen(du.username);
        db.prepare('UPDATE users SET manager_id=NULL WHERE manager_id=?').run(id); db.prepare('DELETE FROM users WHERE id=?').run(id); return send(res, 200, { ok: true }); }
    }
  }
  return send(res, 404, { error: 'Unbekannt' });
}

// ---------- Seiten und Dateien ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.pdf': 'application/pdf', '.mp4': 'video/mp4' };
const PROTECTED = { '/verwaltung.html': 'admin', '/konto.html': 'user' };
const cache = new Map();
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/verwaltung') rel = '/verwaltung.html';
  if (rel === '/konto') rel = '/konto.html';
  if (rel === '/einladung') rel = '/einladung.html';
  const need = PROTECTED[rel];
  if (need) {
    const u = currentUser(req);
    if (!u) return redirect(res, '/#anmelden');
    if (u.must_change || (need === 'admin' && !u.is_admin)) return redirect(res, '/');
  }
  const f = path.normalize(path.join(SITE_DIR, rel));
  if (!f.startsWith(path.normalize(SITE_DIR + path.sep)) || rel.split('/').some(s => s.startsWith('_') || s.startsWith('.'))) { res.writeHead(404, SEC); return res.end('Nicht gefunden'); }
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, SEC); return res.end('Nicht gefunden'); }
    const type = TYPES[path.extname(f)] || 'application/octet-stream';
    if (type === 'video/mp4') { // Videos mit Byte-Bereichen (Safari/iOS brauchen das)
      const size = st.size, m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400', ...SEC };
      if (!m) { res.writeHead(200, { ...base, 'Content-Length': size }); return req.method === 'HEAD' ? res.end() : fs.createReadStream(f).pipe(res); }
      let a = m[1] === '' ? Math.max(0, size - (+m[2] || 0)) : +m[1], b = m[1] !== '' && m[2] !== '' ? Math.min(+m[2], size - 1) : size - 1;
      if (a > b || a >= size) { res.writeHead(416, { ...base, 'Content-Range': `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { ...base, 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 });
      return req.method === 'HEAD' ? res.end() : fs.createReadStream(f, { start: a, end: b }).pipe(res);
    }
    const gz = /gzip/.test(req.headers['accept-encoding'] || '') && /html|javascript|css|svg/.test(type);
    const key = f + ':' + st.mtimeMs + ':' + gz;
    const h = { 'Content-Type': type, 'Cache-Control': need ? 'no-store' : 'no-cache', ...SEC, ...(gz ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}) };
    if (cache.has(key)) { res.writeHead(200, h); return res.end(req.method === 'HEAD' ? undefined : cache.get(key)); }
    fs.readFile(f, (e2, buf) => {
      if (e2) { res.writeHead(404, SEC); return res.end('Nicht gefunden'); }
      const out = gz ? zlib.gzipSync(buf, { level: 6 }) : buf;
      if (out.length < 20e6) cache.set(key, out);
      res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : out);
    });
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      await api(req, res, url);
      // nach jeder Änderung (Zugang angelegt, Spiele geändert, gesperrt, Familie …) das Zugangsende nachführen
      if (req.method !== 'GET' && !url.pathname.startsWith('/api/intern/')) try { syncZugang(); } catch (e) { console.error('Zugang abgleichen:', e.message); }
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SEC); return res.end(); }
    serveStatic(req, res, url);
  } catch (e) {
    if (!res.headersSent) send(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 500, { error: e.code ? e.message : 'Serverfehler' });
    if (!e.code) console.error(e);
  }
}).listen(PORT, () => console.log(`Tonisteiner Spiele (Konten) läuft auf Port ${PORT}`));
