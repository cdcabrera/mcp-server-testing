FROM node:22-slim AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build \
 && npm prune --omit=dev --ignore-scripts

FROM node:22-slim

WORKDIR /app
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist         ./dist

# Install system tools for various MCP tools
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    grep \
    file \
    diffutils \
    tree \
    fd-find \
    findutils \
    jq \
    procps \
    lsof \
    net-tools \
    curl \
    ca-certificates \
    podman \
    podman-compose \
    && ARCH=$(uname -m) \
    && if [ "$ARCH" = "x86_64" ]; then YQ_ARCH="amd64"; else YQ_ARCH="arm64"; fi \
    && curl -L "https://github.com/mikefarah/yq/releases/download/v4.53.3/yq_linux_${YQ_ARCH}" -o /usr/bin/yq \
    && chmod +x /usr/bin/yq \
    && ln -s /usr/bin/fdfind /usr/bin/fd \
    && rm -rf /var/lib/apt/lists/*

ENV ROOT_DIRECTORY=/data
ENV ALLOW_WRITE=false

VOLUME /data
ENTRYPOINT ["node", "--experimental-sqlite", "dist/index.js"]
