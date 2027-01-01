FROM docker.io/denoland/deno:bin-2.9.6@sha256:456e1a0fada18d727c3f38eb4937218c1b46924c832b713dcf9358eb32ff15a6 AS deno
FROM ghcr.io/supabase/gotrue@sha256:c0c25187a6b835e65a6f6e6c6b39d090e832d40e6de5186f2c038e0411944232 AS auth
FROM ghcr.io/supabase/storage-api@sha256:528ec49c3c32561908b07ee91bced7f8456f3b688164e341eaa422441767a0bd AS storage
FROM ghcr.io/supabase/realtime@sha256:3211f8ebd59edcd0aa772186f1c8249c82c6b1ae5565f40dedb7aa93e951fe37 AS realtime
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
COPY --from=deno /deno /usr/local/bin/deno
COPY deno.lock ./
COPY apps/ apps/
COPY packages/ packages/
COPY scripts/ scripts/
COPY supabase/functions/ supabase/functions/
COPY config/ config/
COPY supabase/config.toml supabase/config.toml
ARG SOURCE_SHA
ENV DENO_NO_UPDATE_CHECK=1
RUN node config/ops/images/dev-runtime/prepare-migrate.mjs "$SOURCE_SHA"

FROM docker.io/library/node:24.22.1-alpine3.23@sha256:47019ffab12a48f49795a8279603f87e91a64de017fb9aa874e64f489b686079 AS runtime-node

# The pinned Storage API carries musl-linked Node modules.
FROM docker.io/library/postgres:17-alpine3.23@sha256:833be86fa9cbc2e12ca52ecf8afa306a3f20f6f57772037caeae65075aeb4616
WORKDIR /app
COPY --from=runtime-node /usr/local/bin/node /usr/local/bin/node
COPY --from=runtime-node /usr/lib/libgcc_s.so.1 /usr/lib/libgcc_s.so.1
COPY --from=runtime-node /usr/lib/libstdc++.so.6.0.34 /usr/lib/libstdc++.so.6
COPY --from=build /out/bin/supabase /usr/local/lib/supabase-cli/supabase
COPY --from=build /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 /usr/local/lib/supabase-cli/
COPY --from=build /lib/x86_64-linux-gnu/libc.so.6 /lib/x86_64-linux-gnu/libpthread.so.0 /lib/x86_64-linux-gnu/libdl.so.2 /lib/x86_64-linux-gnu/libm.so.6 /usr/local/lib/supabase-cli/
COPY --chmod=0555 config/ops/images/dev-runtime/supabase-cli /usr/local/bin/supabase
COPY --from=build /out/migrate.cjs ./migrate.cjs
COPY --from=build /out/edge-bundle/ ./edge-bundle/
COPY --from=auth /usr/local/bin/auth /usr/local/lib/upstream-auth/auth
COPY --from=auth /usr/local/etc/auth/migrations/ /usr/local/lib/upstream-auth/migrations/
COPY --from=storage /app/dist/ /usr/local/lib/upstream-storage/dist/
COPY --from=storage /app/migrations/ /usr/local/lib/upstream-storage/migrations/
COPY --from=storage /app/node_modules/ /usr/local/lib/upstream-storage/node_modules/
COPY --from=storage /app/package.json /usr/local/lib/upstream-storage/package.json
COPY --from=realtime /app/lib/realtime-2.129.3/priv/repo/tenant_db_dump_17.sql ./realtime-bootstrap.sql
COPY supabase/config.toml ./supabase/config.toml
COPY supabase/templates/ ./supabase/templates/
COPY supabase/migrations/ ./supabase/migrations/
COPY config/ops/images/dev-runtime/enroll.sql config/ops/images/dev-runtime/proof.sql config/ops/images/dev-runtime/cron-pause.sql ./
COPY scripts/deploy/dev-executor-plan-diagnostic.sql ./dev-executor-plan-diagnostic.sql
COPY --chmod=0555 config/ops/images/dev-runtime/masarx-migrate /usr/local/bin/masarx-migrate
RUN mkdir -p /app/edge-releases && psql --version | grep -q ' 17\.'
RUN --network=none supabase --version
ENV MASARX_RUN_MIGRATION_ENTRYPOINT=1
ENTRYPOINT []
CMD ["/usr/local/bin/masarx-migrate"]
