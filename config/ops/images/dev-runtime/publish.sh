#!/usr/bin/env bash
set -euo pipefail
umask 077

here=config/ops/images/dev-runtime

verify_edge_images() {
  local file="${1:-$here/edge-images.json}"
  local entries name ref repo raw child_digest child_raw target_ref image_config
  if ! entries="$(jq -er '
    if type != "object" or length == 0 then
      error("edge image inventory must be a non-empty object")
    else
      to_entries[] | if (.value | type) != "string" then
        error("edge image reference must be a string")
      else
        "\(.key)\t\(.value)"
      end
    end
  ' "$file")"; then
    printf 'Invalid edge image inventory: %s.\n' "$file" >&2
    return 1
  fi
  while IFS=$'\t' read -r name ref; do
    if [[ ! "$ref" =~ ^docker\.io/[a-z0-9][a-z0-9./_-]*@sha256:[0-9a-f]{64}$ ]]; then
      printf 'Invalid pinned edge image reference for %s.\n' "$name" >&2
      return 1
    fi
    repo="${ref%@*}"
    if ! raw="$(docker buildx imagetools inspect "$ref" --raw)"; then
      printf 'Pinned edge image %s (%s) could not be inspected.\n' "$name" "$ref" >&2
      return 1
    fi
    if jq -e 'type == "object" and (.manifests | type) == "array"' >/dev/null 2>&1 <<<"$raw"; then
      if ! child_digest="$(jq -er '
        [.manifests[]
          | select(.platform.os == "linux"
            and .platform.architecture == "amd64"
            and ((.platform.variant // "") == "")
            and ((.annotations["vnd.docker.reference.type"] // "") != "attestation-manifest"))
          | .digest]
        | if length > 0 then .[0] else empty end
      ' <<<"$raw")" || [[ ! "$child_digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
        printf 'Pinned edge image %s (%s) does not expose a linux/amd64 manifest.\n' "$name" "$ref" >&2
        return 1
      fi
      target_ref="$repo@$child_digest"
      if ! child_raw="$(docker buildx imagetools inspect "$target_ref" --raw)" ||
         ! jq -e 'type == "object" and (.config.digest | type) == "string" and (.config.digest | test("^sha256:[0-9a-f]{64}$"))' >/dev/null 2>&1 <<<"$child_raw"; then
        printf 'Pinned edge image %s linux/amd64 manifest (%s) could not be inspected.\n' "$name" "$target_ref" >&2
        return 1
      fi
    elif jq -e 'type == "object" and (.config.digest | type) == "string" and (.config.digest | test("^sha256:[0-9a-f]{64}$"))' >/dev/null 2>&1 <<<"$raw"; then
      target_ref="$ref"
    else
      printf 'Pinned edge image %s (%s) returned an unrecognized manifest.\n' "$name" "$ref" >&2
      return 1
    fi
    if ! image_config="$(docker buildx imagetools inspect "$target_ref" --format '{{json .Image}}')" ||
       ! jq -e 'type == "object" and .os == "linux" and .architecture == "amd64"' >/dev/null 2>&1 <<<"$image_config"; then
      printf 'Pinned edge image %s (%s) is not a linux/amd64 image.\n' "$name" "$target_ref" >&2
      return 1
    fi
  done <<<"$entries"
}

protected_nightly() {
  [[ ${GITHUB_REPOSITORY:-} == MasarX/masarx-platform &&
     ${GITHUB_REF:-} == refs/heads/main && ${GITHUB_REF_PROTECTED:-} == true &&
     ( ( ${GITHUB_WORKFLOW_REF:-} == "$GITHUB_REPOSITORY/.github/workflows/nightly.yml@$GITHUB_REF" &&
         ( ${GITHUB_EVENT_NAME:-} == schedule || ${GITHUB_EVENT_NAME:-} == workflow_dispatch ) ) ||
       ( ${GITHUB_WORKFLOW_REF:-} == "$GITHUB_REPOSITORY/.github/workflows/main.yml@$GITHUB_REF" &&
         ( ${GITHUB_EVENT_NAME:-} == push || ${GITHUB_EVENT_NAME:-} == workflow_dispatch ) ) ) ]]
}

buildkit_cache_args() {
  local image="$1"
  if [[ ${MASARX_ENABLE_GHCR_BUILDCACHE:-false} != true ]]; then
    return 0
  fi
  printf '%s\n' --cache-from "type=registry,ref=${image}:buildcache"
  if protected_nightly; then
    printf '%s\n' --cache-to "type=registry,ref=${image}:buildcache,mode=max"
  fi
}

main() {
dir=${RUNNER_TEMP:?}/dev-container-images
sha=${EXPECTED_SHA:-${GITHUB_SHA:?}}
registry=ghcr.io/masarx
builder=masarx-dev-runtime-builder
products=(console console-v2 portal landing migrate)

protected_nightly
[[ "$sha" =~ ^[a-f0-9]{40}$ && "$(git rev-parse HEAD)" == "$sha" &&
   ${GATE_ATTEMPT:-} == "${GITHUB_RUN_ATTEMPT:?}" && "$(uname -m)" == x86_64 ]]
verify_edge_images "$here/edge-images.json"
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
trap 'rm -f "$dir/profile.json" "$dir/turnstile-site-key" "$dir/digests-next.json"; docker buildx rm -f "$builder" >/dev/null 2>&1 || true; docker logout ghcr.io >/dev/null 2>&1 || true' EXIT

printf '%s' "${GHCR_TOKEN:?}" | docker login ghcr.io --username "${GITHUB_ACTOR:?}" --password-stdin
unset GHCR_TOKEN
# Digest-pinned moby/buildkit (buildx-stable-1 multi-arch OCI index, verified 2026-12-14).
docker buildx create --name "$builder" --driver docker-container \
  --driver-opt image=moby/buildkit@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c \
  --use >/dev/null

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
  mapfile -t cache_options < <(buildkit_cache_args "$image")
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
  docker buildx build --builder "$builder" --platform linux/amd64 --load --provenance=false --sbom=false \
    --file "$here/$service.Dockerfile" --build-arg "SOURCE_SHA=$sha" \
    "${cache_options[@]}" "${build_options[@]}" \
    --label "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" \
    --label "org.opencontainers.image.revision=$sha" --tag "$image:$sha" .
done

console_v2_origin="$(jq -er '.hosts["console-v2"] | "https://\(.)"' "$dir/profile.json")"
bash "$here/smoke-frontends.sh" "$registry/masarx-platform" "$sha" "$console_v2_origin"
bash "$here/smoke-migrate.sh" "$registry/masarx-platform-migrate:$sha" "$sha"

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
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
