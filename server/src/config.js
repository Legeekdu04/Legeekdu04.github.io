import crypto from 'node:crypto';
import path from 'node:path';

const env = process.env;
const port = Number(env.PORT || 8787);

let sessionSecret = env.SESSION_SECRET || '';
if (!sessionSecret) {
  sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn('⚠ SESSION_SECRET absent : secret aléatoire généré (sessions perdues au redémarrage).');
}

export const config = {
  port,
  // URL publique du backend (utilisée pour le callback OAuth et le relais WebSocket)
  publicApiUrl: (env.PUBLIC_API_URL || `http://localhost:${port}`).replace(/\/$/, ''),
  // Origine du frontend GitHub Pages, ex. https://legeekdu04.github.io
  frontendUrl: env.FRONTEND_URL || 'http://localhost:8000/',
  githubClientId: env.GITHUB_CLIENT_ID || '',
  githubClientSecret: env.GITHUB_CLIENT_SECRET || '',
  sessionSecret,
  // Liste blanche des logins GitHub autorisés (vide = personne)
  allowedUsers: (env.ALLOWED_GITHUB_USERS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  dataDir: path.resolve(env.DATA_DIR || './data'),
  qemuBin: env.QEMU_SYSTEM || 'qemu-system-x86_64',
  qemuImgBin: env.QEMU_IMG || 'qemu-img',
  maxUploadBytes: Number(env.MAX_UPLOAD_MB || 4096) * 1024 * 1024,
  maxVmsPerUser: Number(env.MAX_VMS_PER_USER || 3),
  maxRunningPerUser: Number(env.MAX_RUNNING_PER_USER || 1),
  maxRamMb: Number(env.MAX_RAM_MB || 2048),
  maxCpus: Number(env.MAX_CPUS || 2),
};
