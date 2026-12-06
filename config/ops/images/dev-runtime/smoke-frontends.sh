#!/usr/bin/env bash
set -euo pipefail

prefix=${1:?image prefix is required}
sha=${2:?source SHA is required}
container=
trap '[[ -z "$container" ]] || docker rm -f "$container" >/dev/null' EXIT
for service in console console-v2 portal landing; do
  case "$service" in
    console) port=3001 ;;
    portal) port=3002 ;;
    *) port=8080 ;;
  esac
  container="$(docker run --detach --publish "127.0.0.1::$port" "$prefix-$service:$sha")"
  url="http://$(docker port "$container" "$port/tcp")"
  directory="$(mktemp -d)"
  curl -fsS --retry 10 --retry-all-errors --retry-max-time 45 --max-time 10 -D "$directory/headers" \
    "$url/__masarx_health" > "$directory/health.json"
  jq -e --arg sha "$sha" --arg svc "$service" '. == {commit: $sha, service: $svc}' "$directory/health.json" >/dev/null
  rg -qi '^cache-control: no-store\s*$' "$directory/headers"
  curl -fsSL -H 'Accept: text/html' --max-redirs 3 --max-time 10 "$url/" >/dev/null
  case "$service" in
    console-v2)
      curl -fsS -H 'Accept: text/html' --max-time 10 "$url/auth/callback" >/dev/null
      [[ "$(curl -sS -o /dev/null -w '%{http_code}' -H 'Accept: text/html' --max-time 10 "$url/assets/missing.js")" == 404 ]]
      docker exec "$container" wget -q -O /dev/null "http://127.0.0.1:$port/__masarx_health"
      ;;
    landing)
      curl -fsS --max-time 10 "$url/ar/track/" >/dev/null
      docker exec "$container" wget -q -O /dev/null "http://127.0.0.1:$port/__masarx_health"
      ;;
  esac
  rm -r "$directory"
  docker rm -f "$container" >/dev/null
  container=
done
