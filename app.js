// noVNC est chargé à la demande : si le CDN échoue, le reste de l'app fonctionne quand même
async function loadRFB() {
  for (const file of ['core/rfb.js', 'lib/rfb.js']) {
    try {
      const mod = await import(`https://cdn.jsdelivr.net/npm/@novnc/novnc@1.5.0/${file}`);
      const RFB = mod.default ?? mod.RFB;
      if (RFB) return RFB;
    } catch (err) {
      console.warn(`noVNC : échec de chargement de ${file}`, err);
    }
  }
  throw new Error('Impossible de charger noVNC depuis le CDN');
}

const API = window.APP_CONFIG.API_URL.replace(/\/$/, '');
const $ = (sel) => document.querySelector(sel);

let token = sessionStorage.getItem('token');
let rfb = null;
let state = { images: [], vms: [] };
let selectKey = '';

// Le backend renvoie le token de session dans le fragment d'URL après le login GitHub
const frag = new URLSearchParams(location.hash.slice(1));
if (frag.get('token')) {
  token = frag.get('token');
  sessionStorage.setItem('token', token);
}
const fragError = frag.get('error');
if (location.hash) history.replaceState(null, '', location.pathname);

function showError(msg) {
  $('#global-error').textContent = msg || '';
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

async function api(path, { method = 'GET', json, body, headers = {} } = {}) {
  const opts = { method, headers: { Authorization: `Bearer ${token}`, ...headers }, body };
  if (json !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(json);
  }
  const res = await fetch(API + path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) logout(true);
    throw new Error(data.error || `Erreur ${res.status}`);
  }
  return data;
}

async function action(fn) {
  try {
    showError('');
    await fn();
    await refresh();
  } catch (err) {
    showError(err.message);
  }
}

// ---------- Session ----------

function showLogin() {
  $('#login-section').hidden = false;
  $('#app-section').hidden = true;
  $('#userbox').replaceChildren();
}

function showApp(login) {
  $('#login-section').hidden = true;
  $('#app-section').hidden = false;
  $('#userbox').replaceChildren(
    el('span', { textContent: `Connecté : ${login}` }),
    el('button', { className: 'btn secondary small', textContent: 'Déconnexion', onclick: () => logout(false) }),
  );
}

function logout(silent) {
  closeConsole();
  sessionStorage.removeItem('token');
  token = null;
  if (silent) showError('Session expirée, reconnectez-vous.');
  showLogin();
}

async function init() {
  $('#login-btn').href = `${API}/auth/github/login`;
  if (fragError) showError(fragError);
  if (!token) return showLogin();
  try {
    const me = await api('/api/me');
    showApp(me.login);
    await refresh();
    setInterval(refresh, 2000);
  } catch (err) {
    showError(err.message);
    showLogin();
  }
}

// ---------- Rendu ----------

async function refresh() {
  if (!token) return;
  try {
    const [images, vms] = await Promise.all([api('/api/images'), api('/api/vms')]);
    state = { images, vms };
    renderImages();
    renderVms();
  } catch (err) {
    showError(err.message);
  }
}

function imageStatus(img) {
  if (img.status === 'converting') return `Conversion ${Math.round(img.progress)} %`;
  if (img.status === 'ready') return 'Prête';
  return `Erreur : ${img.error || 'inconnue'}`;
}

function renderImages() {
  $('#images').replaceChildren(
    ...state.images.map((img) =>
      el('li', {},
        el('strong', { textContent: img.name }),
        el('span', { className: `badge ${img.status}`, textContent: imageStatus(img) }),
        el('span', { className: 'meta', textContent: img.sizeBytes ? `${(img.sizeBytes / 1048576).toFixed(0)} Mo` : '' }),
        el('button', {
          className: 'btn small danger',
          textContent: 'Supprimer',
          disabled: img.status === 'converting',
          onclick: () => action(() => api(`/api/images/${img.id}`, { method: 'DELETE' })),
        }),
      ),
    ),
  );

  // Ne reconstruire la liste déroulante que si les images prêtes changent
  const select = $('#image-select');
  const ready = state.images.filter((i) => i.status === 'ready');
  const key = ready.map((i) => i.id).join(',');
  if (key !== selectKey) {
    selectKey = key;
    select.replaceChildren(...ready.map((i) => el('option', { value: i.id, textContent: i.name })));
  }
}

function renderVms() {
  $('#vms').replaceChildren(
    ...state.vms.map((vm) => {
      const isRunning = vm.status === 'running';
      const buttons = isRunning
        ? [
            el('button', { className: 'btn small secondary', textContent: 'Console', onclick: () => openConsole(vm) }),
            el('button', { className: 'btn small secondary', textContent: 'Arrêter', onclick: () => action(() => api(`/api/vms/${vm.id}/stop`, { method: 'POST' })) }),
          ]
        : [
            el('button', {
              className: 'btn small',
              textContent: 'Démarrer',
              onclick: () => action(async () => {
                const started = await api(`/api/vms/${vm.id}/start`, { method: 'POST' });
                openConsole(started);
              }),
            }),
            el('button', { className: 'btn small danger', textContent: 'Supprimer', onclick: () => action(() => api(`/api/vms/${vm.id}`, { method: 'DELETE' })) }),
          ];
      return el('li', {},
        el('strong', { textContent: vm.name }),
        el('span', { className: `badge ${vm.status}`, textContent: vm.status === 'error' ? `Erreur : ${vm.lastError || ''}` : vm.status }),
        el('span', { className: 'meta', textContent: `${vm.ram} Mo · ${vm.cpus} vCPU` }),
        ...buttons,
      );
    }),
  );
}

// ---------- Console VNC (noVNC) ----------

async function openConsole(vm) {
  closeConsole();
  try {
    const RFB = await loadRFB();
    $('#console-card').hidden = false;
    $('#console-name').textContent = `— ${vm.name}`;
    $('#console-password').textContent = vm.vncPassword || '(inconnu)';
    const wsUrl = `${API.replace(/^http/, 'ws')}/ws/vnc/${vm.id}?token=${encodeURIComponent(token)}`;
    rfb = new RFB($('#console'), wsUrl, { credentials: { password: vm.vncPassword || '' } });
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.addEventListener('disconnect', () => {
      if (rfb) showError('Console déconnectée.');
    });
    $('#console-card').scrollIntoView({ behavior: 'smooth' });
  } catch (err) {
    showError(err.message);
  }
}

function closeConsole() {
  if (rfb) {
    rfb.disconnect();
    rfb = null;
  }
  $('#console').replaceChildren();
  $('#console-card').hidden = true;
}

// ---------- Événements ----------

$('#console-close').addEventListener('click', closeConsole);

$('#upload-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = $('#file-input').files[0];
  if (!file) return;
  $('#upload-status').textContent = `Envoi de ${file.name} (${(file.size / 1048576).toFixed(0)} Mo)…`;
  try {
    await api(`/api/images?name=${encodeURIComponent(file.name)}`, {
      method: 'PUT',
      body: file,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    $('#upload-status').textContent = 'Envoyé : conversion lancée.';
    e.target.reset();
    await refresh();
  } catch (err) {
    $('#upload-status').textContent = '';
    showError(err.message);
  }
});

$('#vm-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  action(() => api('/api/vms', {
    method: 'POST',
    json: {
      name: f.get('name'),
      imageId: f.get('imageId'),
      ram: Number(f.get('ram')),
      cpus: Number(f.get('cpus')),
    },
  }));
});

init();
