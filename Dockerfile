FROM node:22-bookworm-slim AS base

WORKDIR /app
RUN useradd --create-home --shell /usr/sbin/nologin app \
  && install -d -o app -g app -m 0700 /run/claude-worker

FROM base AS claude-deps
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm_config_nodedir=/usr/local npm ci --omit=dev

FROM base AS claude-worker
ARG CLAUDE_PACKAGE_VERSION=2.1.303
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tzdata \
  && npm install -g "@anthropic-ai/claude-code@${CLAUDE_PACKAGE_VERSION}" \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o app -g app -m 0700 /claude/accounts
COPY --from=claude-deps /app/node_modules ./node_modules
COPY --chown=app:app src/claude-client.mjs src/claude-usage.mjs src/claude-login.mjs src/claude-worker.mjs ./src/
USER app
ENV NODE_ENV=production
CMD ["node", "src/claude-worker.mjs"]

FROM base AS runner

ARG TARGETARCH
ARG CODEX_PACKAGE_VERSION=0.154.0-alpha.3
ARG ANTIGRAVITY_BUILD=1.5.30-6546581994995712
ARG ANTIGRAVITY_SHA512_ARM64=9d8cd240217558b6bfd78d1128f61972266e2da8461f1c0a099e211042847863c50bc9873232f3927b123901585faa8513375b614cd4318817452b41562f0e83
ARG ANTIGRAVITY_SHA512_AMD64=de52a594377781005cf96e28736e15f9e198abec6c473a366ada3c96072798d37a6327c8af4e6297e9bada5f3a1419c686588d85d09ac59a38335525d99dc868

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git openssh-client tzdata \
  && npm install -g "@openai/codex@${CODEX_PACKAGE_VERSION}" \
  && arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
  && case "$arch" in \
       arm64) agy_rel="linux-arm/cli_linux_arm64.tar.gz"; agy_sha="$ANTIGRAVITY_SHA512_ARM64" ;; \
       amd64) agy_rel="linux-x64/cli_linux_x64.tar.gz"; agy_sha="$ANTIGRAVITY_SHA512_AMD64" ;; \
       *) echo "Unsupported architecture for agy: $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL -o /tmp/agy.tar.gz "https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_BUILD}/${agy_rel}" \
  && echo "${agy_sha}  /tmp/agy.tar.gz" | sha512sum -c - \
  && tar -xzf /tmp/agy.tar.gz -C /tmp antigravity \
  && install -m 0755 /tmp/antigravity /usr/local/bin/agy \
  && rm -f /tmp/agy.tar.gz /tmp/antigravity \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

COPY package.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p /data/app /data/codex-home /data/antigravity-accounts /workspace \
  && chown -R app:app /app /data /workspace

USER app

ENV NODE_ENV=production
ENV PORT=8080
ENV TZ=Europe/Lisbon
ENV DATA_DIR=/data/app
ENV CODEX_HOME=/data/codex-home
ENV ANTIGRAVITY_ACCOUNTS_DIR=/data/antigravity-accounts
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true
ENV WORKSPACE_DIR=/workspace

EXPOSE 8080

CMD ["node", "src/server.mjs"]
