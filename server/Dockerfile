FROM node:22-bookworm-slim

# QEMU : qemu-img (conversion) et qemu-system-x86_64 (VMs)
RUN apt-get update \
 && apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV PORT=8787 DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8787

# Seul le port de l'API doit être publié. Les ports VNC/websocket restent dans le conteneur.
CMD ["node", "src/index.js"]
