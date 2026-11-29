FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates procps bubblewrap util-linux && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/kitchen
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY controller.mjs proxy.mjs scope.txt claude-restricted codex-contained.mjs native-probe.mjs contained.mjs contained-proxy.mjs contained-channel.mjs contained-entry.mjs contained-probe.mjs ./
RUN chmod 755 /opt/kitchen/claude-restricted /opt/kitchen/codex-contained.mjs
RUN groupadd --gid 1000 cook-group 2>/dev/null || true
RUN mkdir -p /workspace /home/cook /run/auth-store && chmod 700 /run/auth-store
ENV HOME=/home/cook CODEX_HOME=/home/cook/.codex CLAUDE_CONFIG_DIR=/home/cook/.claude PATH=/opt/kitchen/node_modules/.bin:/usr/local/bin:/usr/bin:/bin
ENTRYPOINT ["node", "/opt/kitchen/controller.mjs"]
