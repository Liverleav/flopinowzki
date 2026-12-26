# flopinowzki on Railway — slim Node image, no secrets baked in.
# Keystore/passphrase/config/state live on the Railway volume (/data),
# never in this image. Default mode is dry-run (see railway/wrapper.mjs).
FROM node:22-bookworm-slim

# step.sh / push.sh call python3 for small JSON reads.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force

# Only runtime code: scripts, presets, prompts, wrapper. No docs/dashboard,
# no config.json, no wallets/, no logs (also enforced by .dockerignore).
COPY *.mjs *.sh ./
COPY presets ./presets
COPY prompts ./prompts
COPY railway ./railway

RUN chmod +x ./*.sh \
 && mkdir -p /data \
 && chown -R node:node /app /data

ENV NODE_ENV=production \
    FLOP_DATA_DIR=/data \
    FLOP_BOT_ENABLED=false \
    FLOP_PRESET=tiny \
    FLOP_INTERVAL_SECONDS=600

# Railway volumes mount as root-owned; the entrypoint fixes ownership of
# /data, then drops to the unprivileged node user for the wrapper.
COPY railway/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "--max-old-space-size=192", "railway/wrapper.mjs"]
