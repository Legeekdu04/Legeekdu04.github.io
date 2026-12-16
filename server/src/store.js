import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

// Base JSON minimale : images et VMs. Les sessions sont des tokens signés (sans stockage).
export const db = { images: {}, vms: {} };
const file = path.join(config.dataDir, 'db.json');

export function loadDb() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  if (fs.existsSync(file)) Object.assign(db, JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function saveDb() {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, file);
}
