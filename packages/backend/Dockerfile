# Backstage image — self-contained: `docker build -f packages/backend/Dockerfile .` from the repo root builds
# everything (Loop CI builds it exactly like that; nothing has to be built on the host first).
#
#   build    yarn install (all deps) + yarn build:backend  → dist/skeleton.tar.gz + dist/bundle.tar.gz
#   deps     production node_modules only (native modules isolated-vm / better-sqlite3 compiled here)
#   runtime  node + compiled deps + the bundle + TechDocs (mkdocs) — no compilers, no package managers
#
# Cache (CI: GitHub Actions cache, mode=max): the `yarn install` layers re-run only when a package.json or
# yarn.lock changes; a code change rebuilds only the bundle. Builds need ~6 GB RAM — GitHub's runner,
# never the A1 VMs.

# ---------- Stage 1: build the backend + frontend bundle ----------
FROM node:24-trixie-slim AS build

# hadolint ignore=DL3008
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && \
    apt-get install -y --no-install-recommends python3 g++ make && \
    rm -rf /var/lib/apt/lists/*

USER node
WORKDIR /app

# 1) only what `yarn install` reads → this layer stays cached while dependencies don't change
COPY --chown=node:node .yarn ./.yarn
COPY --chown=node:node .yarnrc.yml package.json yarn.lock backstage.json tsconfig.json ./
COPY --chown=node:node packages/app/package.json packages/app/
COPY --chown=node:node packages/backend/package.json packages/backend/
RUN --mount=type=cache,target=/home/node/.yarn/berry,sharing=locked,uid=1000,gid=1000 \
    yarn install --immutable

# 2) the code + build config → bundle
COPY --chown=node:node packages ./packages
COPY --chown=node:node app-config.yaml app-config.production.yaml ./
RUN yarn build:backend && \
    mkdir /tmp/skeleton && tar xzf packages/backend/dist/skeleton.tar.gz -C /tmp/skeleton

# ---------- Stage 2: install production dependencies (with build tools) ----------
FROM node:24-trixie-slim AS deps

# hadolint ignore=DL3008
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && \
    # python3 + g++ + make: native modules (isolated-vm for the scaffolder) may compile on linux/arm64
    apt-get install -y --no-install-recommends python3 g++ make && \
    rm -rf /var/lib/apt/lists/*

USER node
WORKDIR /app

COPY --chown=node:node .yarn ./.yarn
COPY --chown=node:node .yarnrc.yml backstage.json yarn.lock package.json ./

ENV NODE_ENV=production

# The skeleton = the package.json of each package (extracted in `build`): copied as files, so this layer and the
# install below stay cached when only code changed (a tarball would differ on every build).
COPY --from=build --chown=node:node /tmp/skeleton ./
RUN --mount=type=cache,target=/home/node/.yarn/berry,sharing=locked,uid=1000,gid=1000 \
    yarn workspaces focus --all --production && rm -rf "$(yarn cache clean)"

# ---------- Stage 3: runtime (no compilers) ----------
FROM node:24-trixie-slim

# Pull in Debian security fixes released since the base image was built.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get upgrade -y --no-install-recommends && \
    rm -rf /var/lib/apt/lists/*

# Remove the package managers bundled in the Node base image (npm, npx, corepack, yarn v1).
# The backend runs with plain `node`; these are unused at runtime but ship their own
# outdated dependencies (e.g. brace-expansion, undici) that image scanners flag.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

# TechDocs generator (techdocs.generator.runIn: local) — the pod has no Docker.
# MkDocs + techdocs-core in an isolated venv, pinned (same version as local dev).
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends python3 python3-venv && \
    rm -rf /var/lib/apt/lists/* && \
    python3 -m venv /opt/techdocs && \
    /opt/techdocs/bin/pip install --no-cache-dir 'mkdocs-techdocs-core==1.7.1' && \
    (/opt/techdocs/bin/pip uninstall -y pip setuptools || true)   # fewer packages for Trivy to flag
ENV PATH="/opt/techdocs/bin:${PATH}"

# From here on we use the least-privileged `node` user to run the backend.
USER node
WORKDIR /app

ENV NODE_ENV=production

# Dependencies (already compiled) + yarn files from the deps stage
COPY --from=deps --chown=node:node /app ./

# This will include the examples, if you don't need these simply remove this line
COPY --chown=node:node examples ./examples

# Then copy the rest of the backend bundle, along with any other files we might want.
COPY --chown=node:node app-config.yaml app-config.production.yaml ./
COPY --from=build --chown=node:node /app/packages/backend/dist/bundle.tar.gz ./
RUN tar xzf bundle.tar.gz && rm bundle.tar.gz

CMD ["node", "packages/backend", "--config", "app-config.yaml", "--config", "app-config.production.yaml"]
