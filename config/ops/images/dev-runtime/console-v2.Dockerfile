FROM docker.io/library/node:24.22.1-bookworm-slim@sha256:e1582112fb9f152ed38eefcd712efc93fee1becb519fdfa57574d5e07eaa5e7d AS build
WORKDIR /src
COPY .nvmrc package.json package-lock.json ./
COPY apps/console/package.json apps/console/
COPY apps/console-v2/package.json apps/console-v2/
COPY apps/fieldops/package.json apps/fieldops/
COPY apps/portal/package.json apps/portal/
COPY packages/api/package.json packages/api/
COPY packages/api-sdk/package.json packages/api-sdk/
COPY packages/auth/package.json packages/auth/
COPY packages/config/package.json packages/config/
COPY packages/landing-build/package.json packages/landing-build/
COPY packages/mobile-core/package.json packages/mobile-core/
COPY packages/ui/package.json packages/ui/
RUN test "v$(cat .nvmrc | tr -d '\r\n')" = "$(node --version)" && npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig*.json postcss.config.js tailwind.config.js ./
COPY apps/ apps/
COPY packages/ packages/
COPY scripts/ scripts/
COPY assets/ assets/
COPY supabase/functions/ supabase/functions/
COPY tests/fixtures/carrier/vendor-account.synthetic.json tests/fixtures/carrier/
COPY config/ config/
ARG SOURCE_SHA
ARG MASARX_SYNTHETIC_BUILD=0
ARG BROWSER_PROFILE_SEAL
ARG NEXT_PUBLIC_APP_NAME
ARG NEXT_PUBLIC_AUTH_METHODS
ARG NEXT_PUBLIC_LOCALE
RUN --mount=type=secret,id=browser_profile,required=true \
    node config/ops/images/dev-runtime/build-frontend.mjs console-v2 "$SOURCE_SHA"

FROM docker.io/library/node:24.22.1-alpine3.23@sha256:47019ffab12a48f49795a8279603f87e91a64de017fb9aa874e64f489b686079
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build /src/apps/console-v2/dist/ ./public/
COPY --from=build /tmp/release.json ./config/ops/images/dev-runtime/release.json
COPY apps/shared/security-headers.js ./apps/shared/security-headers.js
COPY tooling/apps/console-v2-worker/index.mjs ./tooling/apps/console-v2-worker/index.mjs
COPY config/ops/images/dev-runtime/static-server.mjs ./config/ops/images/dev-runtime/static-server.mjs
USER node
EXPOSE 8080
CMD ["node", "--max-old-space-size=48", "config/ops/images/dev-runtime/static-server.mjs"]
