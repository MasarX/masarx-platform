#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -f "$work"/{push,calls,db-push.log,output}; rmdir "$work"' EXIT
# Exercise the workflow itself, including pipefail and the staging wipe diagnostic.
awk '
  /^          export NO_COLOR=1$/ { capture = 1 }
  capture && /^          apply_status=0$/ { complete = 1; exit }
  capture { print }
  END { if (!complete) exit 1 }
' .github/workflows/deploy.yml > "$work/push"

check() (
  export DEPLOY_ENV=$1
  local sqlstate=$2 expected=$3 status=0 cli=synthetic_cli deploy_temp=$work
  synthetic_cli() {
    [[ "$*" == 'db push --linked --yes' && "$NO_COLOR" == 1 && "$DEPLOY_ENV" == stg ]] || exit 97
    attempt
  }
  node() {
    [[ "$*" == 'scripts/deploy/dev-apply-fence.cjs synthetic_cli' && "$DEPLOY_ENV" == dev ]] || exit 98
    attempt
  }
  attempt() {
    echo push >> "$work/calls"
    if [[ -n "$sqlstate" ]]; then
      echo 'Applying migration 20260101000000_lock.sql...'
      printf 'ERROR: lock conflict (SQLSTATE %s)\nAt statement: 0\nSELECT 1;\n' "$sqlstate" >&2
      return 23
    fi
    echo 'Finished supabase db push.'
  }
  : > "$work/calls"
  [[ "$expected" != 1 ]] || deploy_temp="$work/missing"
  set +e
  (set -e; source "$work/push") > "$work/output" 2>&1
  status=$?
  set -e
  [[ $status == "$expected" && $(wc -l < "$work/calls") == 1 ]]
  if [[ "$expected" == 23 ]]; then
    grep -Fq "SQLSTATE $sqlstate" "$work/db-push.log"
    if [[ "$DEPLOY_ENV" == stg ]]; then grep -Fq 'This candidate will be wiped' "$work/output"; fi
  fi
)

for env in dev stg; do
  check "$env" '' 0
  check "$env" '' 1
  for code in 55P03 40P01 23505; do check "$env" "$code" 23; done
done

# Drive the real DEV launcher without a database. The linked password must never
# enter argv, and a failing CLI must be invoked exactly once.
node <<'NODE'
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const password = require('node:crypto').randomUUID();
let calls = 0;
require('node:child_process').spawn = (command, args, options) => {
  calls++;
  assert.equal(command, 'cli');
  assert.equal(options.env.PGPASSWORD, password);
  assert.deepEqual(args.slice(0, 3), ['db', 'push', '--db-url']);
  assert.deepEqual(args.slice(4), ['--yes']);
  assert(!args.join(' ').includes(password));
  const url = new URL(args[3]);
  assert.equal(url.password, '');
  assert.equal(url.searchParams.get('options'), '-c lock_timeout=3s');
  assert.equal(url.searchParams.get('sslmode'), 'verify-full');
  const child = new EventEmitter();
  process.nextTick(() => child.emit('close', 23));
  return child;
};
const { pushOnce } = require('./scripts/deploy/dev-apply-fence.cjs');
const url = new URL('postgresql://postgres@example.test/postgres?sslmode=verify-full');
url.password = password;
pushOnce('cli', url, password, new AbortController().signal).then(status => {
  assert.equal(status, 23);
  assert.equal(calls, 1);
});
NODE
