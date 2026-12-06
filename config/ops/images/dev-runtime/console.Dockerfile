FROM docker.io/library/node:24.22.1-bookworm-slim@sha256:e1582112fb9f152ed38eefcd712efc93fee1becb519fdfa57574d5e07eaa5e7d AS build
WORKDIR /src
COPY .nvmrc package.json package-lock.json tsconfig*.json postcss.config.js tailwind.config.js ./
COPY apps/ apps/
COPY packages/ packages/
COPY scripts/ scripts/
COPY assets/ assets/
COPY supabase/functions/ supabase/functions/
RUN test "v$(cat .nvmrc | tr -d '\r\n')" = "$(node --version)" && npm ci --ignore-scripts --no-audit --no-fund
COPY config/ config/
ARG SOURCE_SHA
ARG MASARX_SYNTHETIC_BUILD=0
ARG BROWSER_PROFILE_SEAL
ARG NEXT_PUBLIC_APP_NAME
ARG NEXT_PUBLIC_AUTH_METHODS
ARG NEXT_PUBLIC_LOCALE
RUN --mount=type=secret,id=browser_profile,required=true \
    node config/ops/images/dev-runtime/build-frontend.mjs console "$SOURCE_SHA"

FROM docker.io/library/node:24.22.1-bookworm-slim@sha256:e1582112fb9f152ed38eefcd712efc93fee1becb519fdfa57574d5e07eaa5e7d
WORKDIR /app
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3001 NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /src/apps/console/.next/standalone/ ./
COPY --from=build /src/apps/console/.next/static/ ./apps/console/.next/static/
COPY --from=build /src/apps/console/public/ ./apps/console/public/
USER node
EXPOSE 3001
CMD ["node", "apps/console/server.js"]
