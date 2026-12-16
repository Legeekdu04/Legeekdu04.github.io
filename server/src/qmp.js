import net from 'node:net';

// Envoie une commande QMP à QEMU via son socket Unix et renvoie le résultat.
export function qmpExec(sockPath, command, args) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: sockPath });
    let buf = '';
    let stage = 'greeting';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('QMP : délai dépassé'));
    }, 5000);
    const send = (obj) => sock.write(JSON.stringify(obj) + '\n');

    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.QMP) {
          stage = 'caps';
          send({ execute: 'qmp_capabilities' });
        } else if (msg.event) {
          continue;
        } else if (stage === 'caps') {
          stage = 'cmd';
          send({ execute: command, arguments: args });
        } else if (stage === 'cmd') {
          clearTimeout(timer);
          sock.end();
          if (msg.error) reject(new Error(msg.error.desc));
          else resolve(msg.return);
        }
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
