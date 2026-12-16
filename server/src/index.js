import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { config } from './config.js';
import { loadDb } from './store.js';
import { signToken, verifyToken, isAllowed } from './auth.js';
import { httpError } from './errors.js';
import * as images from './images.js';
import * as vms from './vms.js';

const pendingStates = new Map(); // state OAuth -> expiration

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': new URL(config.frontendUrl).origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    Vary: 'Origin',
    ...extra,
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' }));
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

async function readJson(req) {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 64 * 1024) throw httpError(413, 'Requête trop grande');
  }
  try {
    return data ? JSON.parse(data) : {};
  } catch {
    throw httpError(400, 'JSON invalide');
  }
}

function bearerUser(req) {
  const header = req.headers.authorization || '';
  const login = verifyToken(header.startsWith('Bearer ') ? header.slice(7) : null);
  if (!login) throw httpError(401, 'Non connecté');
  if (!isAllowed(login)) throw httpError(403, 'Compte non autorisé');
  return login;
}

// ---------- OAuth GitHub ----------

function githubLogin(res) {
  if (!config.githubClientId) throw httpError(500, 'GitHub OAuth non configuré');
  const state = crypto.randomBytes(16).toString('hex');
  pendingStates.set(state, Date.now() + 10 * 60 * 1000);
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', config.githubClientId);
  url.searchParams.set('redirect_uri', `${config.publicApiUrl}/auth/github/callback`);
  url.searchParams.set('scope', 'read:user');
  url.searchParams.set('state', state);
  redirect(res, url.toString());
}

async function githubCallback(url, res) {
  const front = config.frontendUrl;
  const fail = (msg) => redirect(res, `${front}#error=${encodeURIComponent(msg)}`);

  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const expires = pendingStates.get(state);
  pendingStates.delete(state);
  // Nettoyage des états expirés
  for (const [s, exp] of pendingStates) if (exp < Date.now()) pendingStates.delete(s);
  if (!expires || expires < Date.now() || !code) return fail('Session OAuth invalide, réessayez.');

  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: config.githubClientId,
      client_secret: config.githubClientSecret,
      code,
      redirect_uri: `${config.publicApiUrl}/auth/github/callback`,
    }),
  });
  const { access_token: accessToken } = await tokenRes.json();
  if (!accessToken) return fail('Échec de l\'échange de code avec GitHub.');

  const ghRes = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'qemu-hub',
    },
  });
  const ghUser = await ghRes.json();
  if (!ghUser.login) return fail('Impossible de lire le profil GitHub.');
  if (!isAllowed(ghUser.login)) return fail(`Le compte ${ghUser.login} n'est pas autorisé.`);

  redirect(res, `${front}#token=${signToken(ghUser.login)}`);
}

// ---------- Routes API ----------

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const method = req.method;
  let m;

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    return res.end();
  }
  if (method === 'GET' && p === '/api/health') {
    return sendJson(res, 200, { ok: true, kvm: fs.existsSync('/dev/kvm') });
  }
  if (method === 'GET' && p === '/auth/github/login') return githubLogin(res);
  if (method === 'GET' && p === '/auth/github/callback') return githubCallback(url, res);

  const user = bearerUser(req);

  if (method === 'GET' && p === '/api/me') return sendJson(res, 200, { login: user });

  if (p === '/api/images') {
    if (method === 'GET') return sendJson(res, 200, images.list(user));
    if (method === 'PUT') {
      const created = await images.upload(user, url.searchParams.get('name') || '', req);
      return sendJson(res, 202, created);
    }
  }
  if (method === 'DELETE' && (m = p.match(/^\/api\/images\/([\w-]+)$/))) {
    images.remove(user, m[1]);
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/vms') {
    if (method === 'GET') return sendJson(res, 200, vms.list(user));
    if (method === 'POST') return sendJson(res, 201, await vms.create(user, await readJson(req)));
  }
  if (method === 'POST' && (m = p.match(/^\/api\/vms\/([\w-]+)\/(start|stop)$/))) {
    const vm = m[2] === 'start' ? await vms.start(user, m[1]) : await vms.stop(user, m[1]);
    return sendJson(res, 200, vm);
  }
  if (method === 'DELETE' && (m = p.match(/^\/api\/vms\/([\w-]+)$/))) {
    await vms.remove(user, m[1]);
    return sendJson(res, 200, { ok: true });
  }

  throw httpError(404, 'Route inconnue');
}

// ---------- Serveur HTTP + relais WebSocket VNC ----------

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!err.status) console.error(err);
    if (res.headersSent) return res.destroy();
    sendJson(res, err.status || 500, { error: err.status ? err.message : 'Erreur interne' });
  });
});

// Le navigateur ne peut pas poser d'en-tête Authorization sur un WebSocket : token en query.
// Le relais est transparent : on rejoue la requête d'upgrade vers le websocket de QEMU (localhost).
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const match = url.pathname.match(/^\/ws\/vnc\/([\w-]+)$/);
  const login = verifyToken(url.searchParams.get('token'));
  const target = match && login && isAllowed(login) ? vms.consoleTarget(login, match[1]) : null;
  if (!target) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }

  const upstream = net.connect(target.port, '127.0.0.1');
  upstream.on('connect', () => {
    let rawRequest = `GET ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      rawRequest += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    upstream.write(`${rawRequest}\r\n`);
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

loadDb();
images.recover();
vms.recover();

if (!config.githubClientId || !config.githubClientSecret) {
  console.warn('⚠ GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET manquants : login impossible.');
}
if (!config.allowedUsers.length) {
  console.warn('⚠ ALLOWED_GITHUB_USERS est vide : personne ne peut se connecter.');
}

server.listen(config.port, () => console.log(`qemu-hub API sur le port ${config.port}`));
