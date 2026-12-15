#!/usr/bin/env bash
set -euo pipefail

prefix=${1:?image prefix is required}
sha=${2:?source SHA is required}
console_v2_origin=${3:?Console V2 origin is required}
container=
directory="$(mktemp -d)"
remove_container() {
  local id="$container"
  container=
  docker rm -f -v "$id" >/dev/null
}
cleanup() {
  local status=$? container_status= directory_status=0
  if [[ -n "$container" ]]; then remove_container || container_status=$?; fi
  rm -r -- "$directory" || directory_status=$?
  if (( status != 0 )); then exit "$status"; fi
  exit "${container_status:-$directory_status}"
}
trap cleanup EXIT
for service in console console-v2 portal landing; do
  case "$service" in
    console) port=3001 ;;
    portal) port=3002 ;;
    *) port=8080 ;;
  esac
  created_container="$(docker create --publish "127.0.0.1::$port" "$prefix-$service:$sha")"
  container="$created_container"
  docker start "$container" >/dev/null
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
  remove_container
done
