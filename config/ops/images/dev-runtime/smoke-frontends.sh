#!/usr/bin/env bash
set -euo pipefail

prefix=${1:?image prefix is required}
sha=${2:?source SHA is required}
console_v2_origin=${3:?Console V2 origin is required}
container=
directory="$(mktemp -d)"
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f -v "$container" >/dev/null; fi
  rm -r "$directory"
}
trap cleanup EXIT
for service in console console-v2 portal landing; do
  case "$service" in
    console) port=3001 ;;
    portal) port=3002 ;;
    *) port=8080 ;;
  esac
  container="$(docker run --detach --publish "127.0.0.1::$port" "$prefix-$service:$sha")"
  url="http://$(docker port "$container" "$port/tcp")"
  status="$(curl -fsS --retry 10 --retry-all-errors --retry-max-time 45 --max-time 10 \
    -D "$directory/headers" -o "$directory/health.json" -w '%{http_code}' "$url/__masarx_health")"
  [[ "$status" == 200 ]]
  jq -e --arg sha "$sha" --arg svc "$service" '. == {commit: $sha, service: $svc}' "$directory/health.json" >/dev/null
  grep -Eqi '^cache-control: no-store[[:space:]]*$' "$directory/headers"
  grep -Eqi '^content-type: application/json([;[:space:]]|$)' "$directory/headers"
  if [[ "$service" == console ]]; then
    redirect="$(curl -fsS -H 'Accept: text/html' --max-time 10 -o /dev/null -w '%{http_code} %{redirect_url}' "$url/")"
    [[ "$redirect" == "307 $console_v2_origin/" ]]
  else
    curl -fsSL -H 'Accept: text/html' --max-redirs 3 --max-time 10 "$url/" >/dev/null
  fi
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
  docker rm -f -v "$container" >/dev/null
  container=
done
