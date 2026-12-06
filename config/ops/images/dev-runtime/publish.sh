#!/usr/bin/env bash
set -euo pipefail
umask 077

here=config/ops/images/dev-runtime
dir=${RUNNER_TEMP:?}/dev-container-images
sha=${GITHUB_SHA:?}
registry=ghcr.io/masarx
products=(console console-v2 portal landing migrate)

[[ ${GITHUB_REPOSITORY:-} == MasarX/masarx-platform && ${GITHUB_EVENT_NAME:-} == push &&
   ${GITHUB_REF:-} == refs/heads/main && ${GITHUB_REF_PROTECTED:-} == true &&
   "$sha" =~ ^[a-f0-9]{40}$ && "$(git rev-parse HEAD)" == "$sha" &&
   ${GATE_ATTEMPT:-} == "${GITHUB_RUN_ATTEMPT:?}" && "$(uname -m)" == x86_64 ]]
mkdir -m 700 "$dir"

node --input-type=module <<'NODE'
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readProfile } from './config/ops/images/dev-runtime/profile.mjs';

const profile = readProfile(process.env.DEV_RUNTIME_BROWSER_PROFILE);
const siteKey = process.env.DEV_RUNTIME_TURNSTILE_SITE_KEY;
if (!/^[A-Za-z0-9_-]{20,128}$/.test(siteKey ?? '') || /^[12]x0{31}AA$/.test(siteKey)) {
  throw new Error('Approved Turnstile site key is required');
}
for (const value of [profile.key, siteKey, ...Object.values(profile.origins)]) {
  console.log('::add-mask::' + value);
  if (value.startsWith('https://')) console.log('::add-mask::' + new URL(value).hostname);
}
const dir = join(process.env.RUNNER_TEMP, 'dev-container-images');
writeFileSync(join(dir, 'profile.json'), profile.bytes, { mode: 0o600 });
writeFileSync(join(dir, 'turnstile-site-key'), siteKey, { mode: 0o600 });
NODE
unset DEV_RUNTIME_BROWSER_PROFILE DEV_RUNTIME_TURNSTILE_SITE_KEY
trap 'rm -f "$dir/profile.json" "$dir/turnstile-site-key" "$dir/digests-next.json"; docker logout ghcr.io >/dev/null 2>&1 || true' EXIT

for service in "${products[@]}"; do
  image="$registry/masarx-platform-$service"
  # Anonymous pull authorization is available for public packages. Fail closed
  # on public packages and on unexpected registry responses.
  status="$(curl -sS --retry 2 --max-time 30 -o /dev/null -w '%{http_code}' --get \
    --data-urlencode 'service=ghcr.io' --data-urlencode "scope=repository:${image#ghcr.io/}:pull" \
    https://ghcr.io/token)"
  case "$status" in
    401|403|404) ;;
    *) printf '%s\n' 'Package privacy could not be established.' >&2; exit 1 ;;
  esac
  build_options=()
  case "$service" in
    migrate) ;;
    *)
      build_options+=(--secret "id=browser_profile,src=$dir/profile.json"
        --build-arg "BROWSER_PROFILE_SEAL=$(sha256sum "$dir/profile.json" | cut -d ' ' -f1)"
        --build-arg NEXT_PUBLIC_APP_NAME --build-arg NEXT_PUBLIC_AUTH_METHODS --build-arg NEXT_PUBLIC_LOCALE)
      ;;
  esac
  if [[ "$service" == landing ]]; then
    build_options+=(--secret "id=turnstile_site_key,src=$dir/turnstile-site-key"
      --build-arg "LANDING_INPUT_SEAL=$(sha256sum "$dir/turnstile-site-key" | cut -d ' ' -f1)")
  fi
  docker buildx build --platform linux/amd64 --load --provenance=false --sbom=false \
    --file "$here/$service.Dockerfile" --build-arg "SOURCE_SHA=$sha" \
    "${build_options[@]}" --label "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" \
    --label "org.opencontainers.image.revision=$sha" --tag "$image:$sha" .
done

console_v2_origin="$(jq -er '.hosts["console-v2"] | "https://\(.)"' "$dir/profile.json")"
bash "$here/smoke-frontends.sh" "$registry/masarx-platform" "$sha" "$console_v2_origin"
bash "$here/smoke-migrate.sh" "$registry/masarx-platform-migrate:$sha" "$sha"

printf '%s' "${GHCR_TOKEN:?}" | docker login ghcr.io --username "${GITHUB_ACTOR:?}" --password-stdin
unset GHCR_TOKEN
printf '{}\n' > "$dir/digests.json"
for service in "${products[@]}"; do
  image="$registry/masarx-platform-$service"
  digest="$(docker push "$image:$sha" | tee /dev/stderr | sed -nE 's/.*digest: (sha256:[a-f0-9]{64}) size:.*/\1/p')"
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
  actual="$(docker buildx imagetools inspect "$image:$sha" --format '{{json .Manifest}}' | jq -er '.digest')"
  [[ "$actual" == "$digest" ]]
  docker buildx imagetools inspect "$image@$digest" --raw >/dev/null
  jq --arg service "$service" --arg digest "$digest" '.[$service] = $digest' \
    "$dir/digests.json" > "$dir/digests-next.json"
  mv "$dir/digests-next.json" "$dir/digests.json"
done

node "$here/manifest.mjs" "$dir"
