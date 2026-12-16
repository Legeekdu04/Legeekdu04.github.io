# QEMU Hub

Site qui permet de :

- se connecter avec **GitHub** (OAuth, liste blanche de comptes) ;
- envoyer une image **ISO / IMG / RAW** et la convertir en **qcow2** (`qemu-img`) avec suivi de progression ;
- créer des **VMs** à partir de ces images (overlay qcow2, le disque de base reste intact) ;
- démarrer une VM avec **QEMU** et l'ouvrir dans le navigateur via **noVNC**.

## Architecture

GitHub Pages ne sert que des fichiers statiques : il ne peut ni lancer QEMU ni garder le secret OAuth.
Le projet est donc séparé en deux parties :

| Partie | Où | Rôle |
|---|---|---|
| Frontend | racine du dépôt (`index.html`, `app.js`, `style.css`, `config.js`) | Interface, hébergée sur GitHub Pages |
| Backend | `server/` (Node 22, sans dépendance npm) | OAuth GitHub, upload, conversion, QEMU, relais VNC |

Le backend doit tourner sur une machine Linux avec QEMU, par exemple un VPS, avec un nom de domaine en HTTPS (`api.example.com`).

## 1. Créer l'OAuth App GitHub

Dans GitHub : *Settings → Developer settings → OAuth Apps → New OAuth App*

- **Homepage URL** : `https://legeekdu04.github.io`
- **Authorization callback URL** : `https://api.example.com/auth/github/callback`

Récupérez le *Client ID* et générez un *Client secret*.

## 2. Configurer le backend

```bash
cd server
cp .env.example .env   # puis renseignez les valeurs
set -a; . ./.env; set +a
npm start
```

Variables importantes :

- `ALLOWED_GITHUB_USERS` : logins autorisés à se connecter (vide = personne).
- `FRONTEND_URL` : origine du site, pour le CORS et la redirection après login.
- `PUBLIC_API_URL` : URL publique de l'API.

## 3. Déployer le backend (Docker recommandé)

```bash
cd server
docker build -t qemu-hub .
docker run -d --name qemu-hub \
  --env-file .env \
  -e DATA_DIR=/data \
  -v qemu-hub-data:/data \
  -p 8787:8787 \
  --device /dev/kvm \
  qemu-hub
```

Mettez ensuite un reverse proxy TLS devant (Caddy, nginx, Traefik) qui envoie `api.example.com` vers `localhost:8787`.
Il doit laisser passer les WebSockets (`Upgrade`), sinon la console ne s'ouvrira pas.

`--device /dev/kvm` est facultatif : sans KVM, QEMU passe en émulation TCG, beaucoup plus lente.

## 4. Configurer le frontend

Dans `config.js` :

```js
window.APP_CONFIG = { API_URL: 'https://api.example.com' };
```

Puis activez GitHub Pages sur la branche principale (*Settings → Pages*). Le site est alors disponible sur `https://legeekdu04.github.io`.

## Sécurité : à lire avant de mettre en ligne

Faire tourner des systèmes d'exploitation fournis par des utilisateurs sur votre serveur est risqué.

- **Isolez le backend** : dédiez une VM ou un hôte au projet, ne le faites pas tourner à côté d'autres services ou de données sensibles.
- **Liste blanche stricte** : `ALLOWED_GITHUB_USERS` reste le principal garde-fou.
- Les VMs utilisent un réseau NAT utilisateur (`-netdev user`) : elles n'accèdent pas au réseau local de l'hôte.
- Les ports VNC et websocket écoutent sur `127.0.0.1` et ne sont pas publiés. Seul le port de l'API doit l'être.
- Les arguments QEMU sont passés en tableau, sans shell. Les noms de fichiers sont générés côté serveur.
- Quotas : `MAX_VMS_PER_USER`, `MAX_RUNNING_PER_USER`, `MAX_RAM_MB`, `MAX_CPUS`, `MAX_UPLOAD_MB`.
- Le token de session est transmis en query string pour la console WebSocket. Il est donc visible dans les journaux du reverse proxy. Désactivez ou filtrez ces journaux si c'est un problème pour vous.

## Limites connues

- Les conversions et VMs ne survivent pas à un redémarrage du backend : les VMs sont marquées arrêtées, les conversions interrompues.
- Les images `.img` compressées (gz, xz) ne sont pas décompressées.
- Le suivi de progression de la conversion s'appuie sur la sortie de `qemu-img -p`.
- Pas de limite de disque par VM hormis la taille de l'image de base.
- Le client noVNC est chargé depuis jsDelivr (`@novnc/novnc@1.5.0`). Vérifiez que le chemin `lib/rfb.js` existe toujours si vous changez de version.

## Dépannage

- `GET /api/health` renvoie `kvm: false` : QEMU tourne sans accélération matérielle.
- Erreur `Démarrage échoué` : le message contient la dernière ligne de stderr de QEMU.
- Console vide ou impossible à ouvrir : vérifiez que le reverse proxy transmet les WebSockets et que le mot de passe VNC est bien saisi.
