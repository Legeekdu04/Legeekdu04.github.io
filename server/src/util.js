import { spawn } from 'node:child_process';

// Attend qu'une condition devienne vraie, sinon rejette après `timeout` ms
export function waitFor(cond, timeout) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - t0 > timeout) return reject(new Error('Délai dépassé'));
      setTimeout(tick, 100);
    };
    tick();
  });
}

// Exécute un binaire avec des arguments en tableau (jamais de shell)
export function run(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(lastLine(stderr) || `code ${code}`)),
    );
  });
}

export function lastLine(text) {
  return text.trim().split(/\r?\n|\r/).filter(Boolean).pop() || '';
}
