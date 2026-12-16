import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import { db, saveDb } from './store.js';
import { httpError } from './errors.js';
import { lastLine } from './util.js';

const imagesDir = path.join(config.dataDir, 'images');
fs.mkdirSync(imagesDir, { recursive: true });

// Extension -> format brut passé à qemu-img (null = déjà du qcow2)
const INPUT_FORMATS = { '.iso': 'raw', '.img': 'raw', '.raw': 'raw', '.qcow2': null };
const QCOW2_MAGIC = Buffer.from([0x51, 0x46, 0x49, 0xfb]); // "QFI\xfb"

export function sanitizeName(name) {
  const base = path.basename(name).replace(/[^\w.-]+/g, '_').slice(0, 100);
  return base || 'image';
}

function publicView(i) {
  return {
    id: i.id,
    name: i.name,
    status: i.status,
    progress: i.progress,
    error: i.error,
    sizeBytes: i.sizeBytes,
    createdAt: i.createdAt,
  };
}

export function list(owner) {
  return Object.values(db.images).filter((i) => i.owner === owner).map(publicView);
}

export function getOwnedImage(owner, id) {
  const image = db.images[id];
  if (!image || image.owner !== owner) throw httpError(404, 'Image introuvable');
  return image;
}

// Reçoit le fichier brut dans le corps de la requête PUT, puis lance la conversion.
export async function upload(owner, rawName, req) {
  const name = sanitizeName(rawName);
  const ext = path.extname(name).toLowerCase();
  if (!Object.hasOwn(INPUT_FORMATS, ext)) {
    throw httpError(400, 'Format non supporté : .iso, .img, .raw ou .qcow2');
  }
  const declared = Number(req.headers['content-length'] || 0);
  if (!declared) throw httpError(411, 'Content-Length requis');
  if (declared > config.maxUploadBytes) throw httpError(413, 'Fichier trop volumineux');

  const id = crypto.randomUUID();
  const sourcePath = path.join(imagesDir, `${id}${ext}`);
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length;
      if (received > config.maxUploadBytes) return cb(httpError(413, 'Fichier trop volumineux'));
      cb(null, chunk);
    },
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(sourcePath));
  } catch (err) {
    fs.rmSync(sourcePath, { force: true });
    throw err;
  }

  const image = {
    id,
    owner,
    name,
    status: 'converting',
    progress: 0,
    error: null,
    sizeBytes: received,
    createdAt: new Date().toISOString(),
    sourcePath,
    qcow2Path: path.join(imagesDir, `${id}.qcow2`),
  };
  db.images[id] = image;
  saveDb();

  if (ext === '.qcow2') {
    const magic = Buffer.alloc(4);
    const fd = fs.openSync(sourcePath, 'r');
    fs.readSync(fd, magic, 0, 4, 0);
    fs.closeSync(fd);
    if (!magic.equals(QCOW2_MAGIC)) fail(image, 'Ce fichier n\'est pas un qcow2 valide');
    else {
      fs.renameSync(sourcePath, image.qcow2Path);
      finish(image);
    }
  } else {
    convert(image, INPUT_FORMATS[ext]);
  }
  return publicView(image);
}

// Conversion ISO/IMG brut -> qcow2 avec suivi de progression (qemu-img -p)
function convert(image, rawFormat) {
  const args = ['convert', '-p', '-O', 'qcow2'];
  if (rawFormat) args.push('-f', rawFormat);
  args.push(image.sourcePath, image.qcow2Path);

  const child = spawn(config.qemuImgBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let tail = '';
  const onChunk = (buf) => {
    tail = (tail + buf.toString()).slice(-2000);
    const matches = [...tail.matchAll(/\((\d+(?:\.\d+)?)\/100%\)/g)];
    if (matches.length) image.progress = Math.min(99, Math.floor(parseFloat(matches.at(-1)[1])));
  };
  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);
  child.on('error', (err) => fail(image, err.message));
  child.on('close', (code) => {
    if (code === 0) finish(image);
    else fail(image, lastLine(tail) || `qemu-img a échoué (code ${code})`);
  });
}

function finish(image) {
  image.status = 'ready';
  image.progress = 100;
  image.sizeBytes = fs.statSync(image.qcow2Path).size;
  fs.rmSync(image.sourcePath, { force: true });
  saveDb();
}

function fail(image, message) {
  image.status = 'error';
  image.error = message;
  fs.rmSync(image.qcow2Path, { force: true });
  fs.rmSync(image.sourcePath, { force: true });
  saveDb();
}

export function remove(owner, id) {
  const image = getOwnedImage(owner, id);
  if (image.status === 'converting') throw httpError(409, 'Conversion en cours');
  if (Object.values(db.vms).some((v) => v.imageId === id)) {
    throw httpError(409, 'Une VM utilise cette image : supprimez-la d\'abord');
  }
  fs.rmSync(image.sourcePath, { force: true });
  fs.rmSync(image.qcow2Path, { force: true });
  delete db.images[id];
  saveDb();
}

// Au démarrage du serveur, les conversions en cours ont été interrompues
export function recover() {
  for (const image of Object.values(db.images)) {
    if (image.status === 'converting') fail(image, 'Interrompue par un redémarrage du serveur');
  }
}
