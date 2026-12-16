import crypto from 'node:crypto';
import { config } from './config.js';

const SESSION_MS = 7 * 24 * 3600 * 1000;

function hmac(payload) {
  return crypto.createHmac('sha256', config.sessionSecret).update(payload).digest('base64url');
}

// Token = base64url(JSON{login,exp}) + "." + HMAC
export function signToken(login) {
  const payload = Buffer.from(JSON.stringify({ login, exp: Date.now() + SESSION_MS })).toString('base64url');
  return `${payload}.${hmac(payload)}`;
}

export function verifyToken(token) {
  if (!token) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = Buffer.from(hmac(payload));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  return data.exp > Date.now() ? data.login : null;
}

export function isAllowed(login) {
  return config.allowedUsers.includes(login.toLowerCase());
}
