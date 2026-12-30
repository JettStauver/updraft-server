# Updraft's server. Built from the top of the repo, see compose.yaml. The web app has to be there already: npm run build:web makes it, and
# the public repo comes with it (scripts/server-repo.mjs).
FROM node:24-trixie-slim AS build
WORKDIR /repo
COPY server/package.json server/package-lock.json server/
RUN npm ci --prefix server --omit=dev --no-audit --no-fund
COPY . .
RUN test -f website/public/app/index.html || { echo 'The web app is missing. Run npm run build:web first.'; exit 1; }

FROM node:24-trixie-slim
WORKDIR /app
COPY --from=build /repo/package.json ./
COPY --from=build /repo/server server
COPY --from=build /repo/website/src website/src
COPY --from=build /repo/website/public website/public
RUN mkdir -p /data /run/updraft && chown node:node /data && chmod 700 /data
USER node
ENV DATA=/data NODE_ENV=production NODE_OPTIONS=--disable-warning=ExperimentalWarning
HEALTHCHECK --interval=30s --start-period=20s CMD ["node", "-e", "fetch('http://localhost:8787/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server/self-host/server.mjs"]
