import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { db, saveDb } from './store.js';
import { httpError } from './errors.js';
import { qmpExec } from './qmp.js';
import { run, waitFor } from './util.js';
import * as images from './images.js';

const vmsDir = path.join(config.dataDir, 'vms');
const runDir = path.join(os.tmpdir(), 'qemu-hub-run');
fs.mkdirSync(vmsDir, { recursive: true });
fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });

// Chaque VM running occupe un "slot" : display VNC 127.0.0.1:slot et websocket 127.0.0.1:WS_BASE+slot
const SLOTS = 100;
const WS_BASE = 7000;
const running = new Map(); // vmId -> { child, slot, password, qmpSock }
const usedSlots = new Set();

function getOwned(owner, id) {
  const vm = db.vms[id];
  if (!vm || vm.owner !== owner) throw httpError(404, 'VM introuvable');
  return vm;
}

function view(vm) {
  const r = running.get(vm.id);
  return {
    id: vm.id,
    name: vm.name,
    imageId: vm.imageId,
    ram: vm.ram,
    cpus: vm.cpus,
    status: vm.status,
    lastError: vm.lastError || null,
    createdAt: vm.createdAt,
    vncPassword: r ? r.password : null,
  };
}

export function list(owner) {
  return Object.values(db.vms).filter((v) => v.owner === owner).map(view);
}

export async function create(owner, body) {
  const name = String(body.name || '').trim().slice(0, 40) || 'vm';
  if (!/^[\w .-]+$/.test(name)) throw httpError(400, 'Nom invalide (lettres, chiffres, espaces, - _ .)');

  const ram = Number(body.ram ?? 1024);
  const cpus = Number(body.cpus ?? 1);
  if (!Number.isInteger(ram) || ram < 256 || ram > config.maxRamMb) {
    throw httpError(400, `RAM entre 256 et ${config.maxRamMb} Mo`);
  }
  if (!Number.isInteger(cpus) || cpus < 1 || cpus > config.maxCpus) {
    throw httpError(400, `vCPU entre 1 et ${config.maxCpus}`);
  }

  const image = images.getOwnedImage(owner, String(body.imageId || ''));
  if (image.status !== 'ready') throw httpError(409, 'Image pas encore prête');

  const count = Object.values(db.vms).filter((v) => v.owner === owner).length;
  if (count >= config.maxVmsPerUser) throw httpError(403, 'Limite de VMs atteinte');

  // Overlay qcow2 : le disque de base reste intact, chaque VM écrit dans son propre fichier
  const id = crypto.randomUUID();
  const dir = path.join(vmsDir, id);
  const diskPath = path.join(dir, 'disk.qcow2');
  fs.mkdirSync(dir, { recursive: true });
  try {
    await run(config.qemuImgBin, ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', image.qcow2Path, diskPath]);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw httpError(500, `Création du disque échouée : ${err.message}`);
  }

  const vm = {
    id,
    owner,
    name,
    imageId: image.id,
    ram,
    cpus,
    status: 'stopped',
    createdAt: new Date().toISOString(),
    diskPath,
  };
  db.vms[id] = vm;
  saveDb();
  return view(vm);
}

export async function start(owner, id) {
  const vm = getOwned(owner, id);
  if (running.has(id)) return view(vm);
  if (!fs.existsSync(vm.diskPath)) throw httpError(409, 'Disque introuvable');

  const activeCount = Object.values(db.vms).filter((v) => v.owner === owner && v.status === 'running').length;
  if (activeCount >= config.maxRunningPerUser) throw httpError(403, 'Trop de VMs en cours d\'exécution');

  const slot = [...Array(SLOTS).keys()].find((s) => !usedSlots.has(s));
  if (slot === undefined) throw httpError(503, 'Capacité du serveur atteinte');
  usedSlots.add(slot);

  const qmpSock = path.join(runDir, `${id.slice(0, 8)}-${slot}.sock`);
  fs.rmSync(qmpSock, { force: true });
  // VNC ne retient que 8 caractères
  const password = crypto.randomBytes(6).toString('base64url').slice(0, 8);
  const kvm = fs.existsSync('/dev/kvm');

  const args = [
    '-name', `qemu-hub-${id}`,
    '-accel', kvm ? 'kvm' : 'tcg',
    '-m', String(vm.ram),
    '-smp', String(vm.cpus),
    '-drive', `file=${vm.diskPath},format=qcow2,if=virtio`,
    // Réseau en NAT utilisateur : la VM ne voit pas le réseau de l'hôte
    '-netdev', 'user,id=net0',
    '-device', 'virtio-net-pci,netdev=net0',
    '-vga', 'std',
    '-usb', '-device', 'usb-tablet',
    '-display', 'none',
    '-vnc', `127.0.0.1:${slot},password=on,websocket=${WS_BASE + slot}`,
    '-qmp', `unix:${qmpSock},server=on,wait=off`,
  ];

  const child = spawn(config.qemuBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));

  const entry = { child, slot, password, qmpSock };
  running.set(id, entry);
  vm.status = 'running';
  vm.lastError = null;
  saveDb();

  child.on('error', () => {});
  child.on('exit', (code) => {
    running.delete(id);
    usedSlots.delete(slot);
    fs.rmSync(qmpSock, { force: true });
    const failed = code !== 0 && code !== null;
    vm.status = failed ? 'error' : 'stopped';
    if (failed) vm.lastError = stderr.trim().split('\n').pop() || `QEMU a quitté (code ${code})`;
    saveDb();
  });

  try {
    await waitFor(() => fs.existsSync(qmpSock), 15000);
    // Mot de passe VNC défini à chaud via QMP (retry : le serveur VNC peut démarrer après le socket)
    let lastErr;
    for (let i = 0; i < 10; i++) {
      try {
        await qmpExec(qmpSock, 'set_password', { protocol: 'vnc', password });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    child.kill('SIGTERM');
    throw httpError(500, `Démarrage échoué : ${stderr.trim().split('\n').pop() || err.message}`);
  }
  return view(vm);
}

export async function stop(owner, id) {
  const vm = getOwned(owner, id);
  const entry = running.get(id);
  if (!entry) return view(vm);
  try {
    await qmpExec(entry.qmpSock, 'quit');
  } catch {
    entry.child.kill('SIGTERM');
  }
  await waitFor(() => !running.has(id), 8000).catch(() => entry.child.kill('SIGKILL'));
  await waitFor(() => !running.has(id), 3000).catch(() => {});
  return view(vm);
}

export async function remove(owner, id) {
  const vm = getOwned(owner, id);
  if (running.has(id)) throw httpError(409, 'Arrêtez la VM avant de la supprimer');
  fs.rmSync(path.join(vmsDir, id), { recursive: true, force: true });
  delete db.vms[id];
  saveDb();
}

// Cible du relais WebSocket pour la console, uniquement pour le propriétaire et une VM allumée
export function consoleTarget(owner, id) {
  const vm = db.vms[id];
  if (!vm || vm.owner !== owner) return null;
  const entry = running.get(id);
  return entry ? { port: WS_BASE + entry.slot } : null;
}

// Au démarrage du serveur, aucune VM ne tourne plus
export function recover() {
  for (const vm of Object.values(db.vms)) {
    if (vm.status === 'running') vm.status = 'stopped';
  }
  saveDb();
}
