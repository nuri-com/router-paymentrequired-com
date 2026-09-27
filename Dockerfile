FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY *.mjs deployment*.json abliterated.config.json ./
COPY public ./public
COPY clients ./clients
ARG BUILD_SHA
ENV NODE_ENV=production DB_PATH=/state/payments.sqlite BUILD_SHA=${BUILD_SHA}
LABEL org.opencontainers.image.revision=${BUILD_SHA}
USER node
HEALTHCHECK --interval=30s --timeout=5s CMD node --input-type=module -e "import{readFileSync}from'node:fs';import{NETWORK_POLICIES}from'./server.mjs';const c=JSON.parse(readFileSync(process.env.CONFIG_FILE||'./deployment.json'));fetch('http://127.0.0.1:'+NETWORK_POLICIES[c.network].port+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
