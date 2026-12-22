# One image per kind of workload, built from the whole workspace:
#
#   docker build --target service --build-arg SERVICE=keeper -t ballast-keeper .   # one Node service
#   docker build --target tools -t ballast-tools .             # migrations, seeds and operator CLIs (tsx)
#   docker build --target console -t ballast-console \
#     --build-arg VITE_API_URL=https://api.example.com .     # the static console behind Caddy
#
# SERVICE is one of: api, price-guard, indexer, keeper, margin-monitor, ledger, issuer-gateway, payout-hop.
# It is chosen at build time: a service image holds that service and its production dependencies only.
ARG SERVICE=api

FROM node:22-slim AS build
# Node tries IPv4 and IPv6 in turn and gives each attempt 250ms by default; on a network with no IPv6
# route (common in build sandboxes) every attempt times out and downloads fail.
ENV NODE_OPTIONS=--network-family-autoselection-attempt-timeout=5000
RUN corepack enable && corepack prepare pnpm@10.22.0 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm exec turbo run build --filter='!@ballast/console'

FROM build AS console-build
# No default: a console built without the real API address shows a configuration error instead of
# silently calling localhost.
ARG VITE_API_URL=""
ARG VITE_STELLAR_NETWORK_PASSPHRASE=""
ENV VITE_API_URL=$VITE_API_URL VITE_STELLAR_NETWORK_PASSPHRASE=$VITE_STELLAR_NETWORK_PASSPHRASE
RUN pnpm exec turbo run build --filter=@ballast/console

# The one service, its built workspace packages (each package.json's `files`) and production
# dependencies, at the versions in pnpm-lock.yaml. `pnpm deploy` only honours the lockfile when
# workspace packages are injected, and the lockfile has to record that too. Both are set here and not
# in the repository, where they would replace the live workspace links used in development. Do not use
# `--legacy` instead: it ignores the lockfile.
FROM build AS deploy
ARG SERVICE
RUN sed -i 's/^settings:$/&\n  injectWorkspacePackages: true/' pnpm-lock.yaml \
  && pnpm --filter "@ballast/service-${SERVICE}" --config.inject-workspace-packages=true deploy --prod /out \
  && find /out -name '*.test.ts' -delete

# tini is PID 1: it forwards signals to node and reaps orphans. A process without its own SIGTERM
# handler ignores the signal when it is PID 1 itself, and would sit there until Docker kills it.
FROM node:22-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
# As in the build stage: the 250ms default times out on slow links even though the endpoint is reachable.
ENV NODE_OPTIONS=--network-family-autoselection-attempt-timeout=5000
WORKDIR /app
ENTRYPOINT ["/usr/bin/tini", "--"]

# Everything with sources and dev dependencies, for one-shot jobs: `pnpm --filter @ballast/db migrate`.
FROM runtime AS tools
# Shared, so the pnpm fetched here as root is the one the node user runs.
ENV COREPACK_HOME=/usr/local/share/corepack
RUN corepack enable && corepack prepare pnpm@10.22.0 --activate
COPY --from=build /app /app
USER node
CMD ["pnpm", "--filter", "@ballast/db", "migrate"]

FROM runtime AS service-base
COPY --from=deploy /out /app
USER node
CMD ["node", "dist/index.js"]

# HEALTHCHECK cannot depend on a build argument, so each service has a stage and `service` picks one.
FROM service-base AS service-api
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.API_PORT||3000}/healthz`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# The internal services have no public route: any answer, including their 401, means they are serving.
FROM service-base AS service-issuer-gateway
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "fetch(`http://${process.env.ISSUER_GATEWAY_HOST||'127.0.0.1'}:${process.env.ISSUER_GATEWAY_PORT||3001}/`).then(()=>process.exit(0),()=>process.exit(1))"]

FROM service-base AS service-payout-hop
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "fetch(`http://${process.env.PAYOUT_HOP_HOST||'127.0.0.1'}:${process.env.PAYOUT_HOP_PORT||3002}/`).then(()=>process.exit(0),()=>process.exit(1))"]

# Workers: no port to probe.
FROM service-base AS service-price-guard
FROM service-base AS service-indexer
FROM service-base AS service-keeper
FROM service-base AS service-margin-monitor
FROM service-base AS service-ledger

FROM caddy:2-alpine AS console
COPY --from=console-build /app/apps/console/dist /srv

FROM service-${SERVICE} AS service
