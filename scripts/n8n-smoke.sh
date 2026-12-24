#!/usr/bin/env bash
# Prove the committed n8n workflow against the pinned n8n image, by hand (not in CI): import and
# publish as scripts/deploy.sh does, then let it drive a cycle on a stand-in worker (the real phase
# list, session and control server around empty passes: scripts/lib/n8n-smoke-worker.mjs).
#
#   scripts/n8n-smoke.sh        about 7 minutes; needs 2 GiB of MemAvailable
#
# Checks: the import and publish commands and their exit codes; a tick that meets an open cycle (409)
# ends as "skipped"; the next one calls every phase in order; one whose cycle had a failed phase still
# calls them all and ends red; a wrong token fails the execution; the token is not stored in n8n's database; n8n's memory. The n8n container takes its image, environment,
# limits, healthcheck and network layout (internal network with static addresses, second network for the
# published port) from infra/compose.yml, on another subnet. Only bf-test-n8n-* containers, networks and
# volumes, on a random loopback port, removed on exit; it never touches the live stack.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"
source scripts/lib/pull-image.sh
STACK_DIR=/nonexistent
source scripts/lib/n8n.sh  # n8n_cli, as deploy.sh runs it

WORKFLOW=infra/n8n/workflows/blueflare-sync-cycle.json
WORKFLOW_ID=$(jq -er .id "$WORKFLOW")
N8N=bf-test-n8n-$$ WORKER=bf-test-n8n-worker-$$ NET=bf-test-n8n-net-$$ UI_NET=bf-test-n8n-ui-$$ VOLUME=bf-test-n8n-data-$$
WORK=$(mktemp -d /tmp/bf-test-n8n.XXXXXX)
TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
N8N_CONTAINER=$N8N
started=$SECONDS

say() { printf '[%4ds] %s\n' $((SECONDS - started)) "$*"; }
fail() {
  say "FAIL $*"
  docker logs --tail 15 "$WORKER" 2>&1 | sed 's/^/  worker | /' || true
  docker logs --tail 15 "$N8N" 2>&1 | sed 's/^/  n8n | /' || true
  exit 1
}
cleanup() {
  docker rm -f -v "$N8N" "$WORKER" >/dev/null 2>&1 || true
  docker network rm "$NET" "$UI_NET" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

exec 9>>"${BF_TEST_HEAVY_LOCK:-/tmp/bf-test-heavy.lock}"
flock -n 9 || { say "waiting for another heavy test step"; flock 9; }
avail=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
((avail >= 2048)) || { say "ABORT MemAvailable ${avail} MiB < 2048 MiB (production shares this host)"; exit 1; }

# The n8n service exactly as compose resolves it.
BLUEFLARE_ENV_FILE="$ROOT/backend/.env.example" docker compose --env-file backend/.env.example -f infra/compose.yml \
  config --format json >"$WORK/compose.json"
jq .services.n8n "$WORK/compose.json" >"$WORK/n8n.json"
conf() { jq -r "$1" "$WORK/n8n.json"; }
# compose's addresses, one subnet further: its own is taken once the stack runs n8n.
SUBNET=$(jq -r '.networks.orchestrator.ipam.config[0].subnet' "$WORK/compose.json" | awk -F. '{print $1 "." $2 "." $3 + 1}')
WORKER_IP=$SUBNET.$(jq -r '.services.worker.environment.WORKER_CONTROL_HOST' "$WORK/compose.json" | cut -d. -f4)
N8N_IP=$SUBNET.$(conf .networks.orchestrator.ipv4_address | cut -d. -f4)
IMAGE=$(conf .image)
conf '.environment | to_entries[] | select(.key != "WORKER_CONTROL_TOKEN") | "\(.key)=\(.value)"' >"$WORK/n8n.env"
pull_image "$IMAGE"

# The committed file, and the same workflow ticking every minute.
mkdir "$WORK/workflows"
cp "$WORKFLOW" "$WORK/workflows/committed.json"
jq '(.nodes[] | select(.type == "n8n-nodes-base.scheduleTrigger") | .parameters.rule.interval[0].minutesInterval) = 1' \
  "$WORKFLOW" >"$WORK/workflows/minutely.json"
chmod -R a+rX "$WORK"

start_worker() { # <token>
  docker rm -f "$WORKER" >/dev/null 2>&1 || true
  docker run -d --name "$WORKER" --network "$NET" --ip "$WORKER_IP" --network-alias worker --memory 256m \
    -e WORKER_CONTROL_TOKEN="$1" -e WORKER_CONTROL_HOST="$WORKER_IP" -v "$ROOT/backend/src:/backend/src:ro" -v "$ROOT/scripts/lib/n8n-smoke-worker.mjs:/smoke-worker.mjs:ro" \
    --entrypoint node "$IMAGE" /smoke-worker.mjs >/dev/null
  local i
  for i in $(seq 30); do docker logs "$WORKER" 2>&1 | grep -q 'n8n mode: control server' && break; sleep 1; done
}
control() { curl -sS --max-time 60 -X "$1" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' ${3:+-d "$3"} "http://$WORKER_IP:3300/internal/worker$2"; }
calls() { docker logs "$WORKER" 2>&1 | grep '^{"call"' || true; }
# wait_calls <jq filter over the slurped calls> <what>
wait_calls() {
  local i
  for i in $(seq 100); do calls | jq -se "$1" >/dev/null && return 0; sleep 1; done
  fail "timed out waiting for $2"
}
cli() { n8n_cli "$@" >"$WORK/cli.log" 2>&1; }

docker network create --internal --subnet "$SUBNET.0/24" "$NET" >/dev/null
docker network create "$UI_NET" >/dev/null
docker volume create "$VOLUME" >/dev/null
start_worker "$TOKEN"
docker run -d --name "$N8N" --network "$UI_NET" --network name="$NET",ip="$N8N_IP" -p 127.0.0.1::5678 --memory "$(conf .mem_limit)" --memory-swap "$(conf .memswap_limit)" \
  --cpus "$(conf .cpus)" --env-file "$WORK/n8n.env" -e WORKER_CONTROL_TOKEN="$TOKEN" \
  -v "$VOLUME:/home/node/.n8n" -v "$WORK/workflows:/workflows:ro" "$IMAGE" >/dev/null
mapfile -t health < <(conf '.healthcheck.test[1:][]')
say "waiting for n8n ($IMAGE) with compose's healthcheck"
for i in $(seq 90); do docker exec "$N8N" "${health[@]}" 2>/dev/null && break; sleep 2; ((i < 90)) || fail "n8n never became ready"; done
ui=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://$(docker port "$N8N" 5678/tcp | head -n1)/")
[[ $ui == 200 ]] || fail "the UI answers $ui on the published loopback port"
say "PASS ready, UI on the published loopback port"

memory() {
  printf 'n8n memory now %s, peak %s MiB (page cache included), oom_kill %s' "$(docker stats --no-stream --format '{{.MemUsage}}' "$N8N")" \
    "$(docker exec "$N8N" cat /sys/fs/cgroup/memory.peak | awk '{print int($1 / 1048576)}')" \
    "$(docker exec "$N8N" awk '/^oom_kill /{print $2}' /sys/fs/cgroup/memory.events)"
}
say "$(memory)"

# 1. The commands deploy.sh relies on.
import() {
  cli import:workflow --input="/workflows/$1" || { echo "exit $?, $(memory)"; cat "$WORK/cli.log"; fail "import of $1"; }
  grep -q 'Successfully imported 1 workflow' "$WORK/cli.log" || { cat "$WORK/cli.log"; fail "import of $1: no success line"; }
}
publish() { cli publish:workflow --id="$WORKFLOW_ID" || { cat "$WORK/cli.log"; fail "publish"; }; }
import committed.json
publish
if cli publish:workflow --id=no-such-workflow; then fail "publishing an unknown id exited 0: deploy.sh could not see a failure"; fi
if cli import:workflow --input=/workflows/none.json; then fail "importing a missing file exited 0"; fi
say "PASS the committed workflow imports and publishes; failures exit non-zero"

# 2. A cycle is open when the first tick comes: 409, skipped.
cycle=$(control POST /cycle '{"executionId":"smoke-holder"}' | jq -er .cycleId)
import minutely.json   # over the published one, as a deploy does
publish
wait_calls 'any(.[]; .call == "POST /internal/worker/cycle" and .status == 409)' "a tick that meets the open cycle"
for phase in $(control GET /phases | jq -r '.phases[].name'); do control POST "/cycle/$cycle/phase/$phase" >/dev/null; done
control POST "/cycle/$cycle/end" >/dev/null
[[ $(control GET /status | jq -r .last.outcome) == ok ]] || fail "the holder's cycle did not end ok"
say "PASS a tick that meets an open cycle gets 409"

# 3. A later tick drives the whole cycle.
own=$(calls | wc -l)
wait_calls ".[$own:] | any(.[]; .call | endswith(\"/end\"))" "a cycle driven by n8n"
control GET /phases | jq -c '["POST /internal/worker/cycle"] + [.phases[].name | "POST /internal/worker/cycle/<id>/phase/" + .] + ["POST /internal/worker/cycle/<id>/end"]' >"$WORK/expected"
calls | tail -n +$((own + 1)) | jq -sc '[.[] | select(.call | startswith("POST")) | select(.status != 409)] | .[:([.[].call | endswith("/end")] | index(true)) + 1]' >"$WORK/driven"
[[ $(jq -c 'map(.call)' "$WORK/driven") == "$(cat "$WORK/expected")" ]] || { jq . "$WORK/driven"; fail "n8n did not call every phase in order"; }
[[ $(jq -c 'map(.status) | unique' "$WORK/driven") == '[200,201]' ]] || { jq . "$WORK/driven"; fail "a call was refused"; }
last=$(control GET /status | jq -c '.last | {driver, outcome, phasesRun, phasesSkipped, durationMs}')
[[ $(jq -r '.driver + " " + .outcome' <<<"$last") == "n8n ok" ]] || fail "last cycle: $last"
say "PASS n8n drove $(($(jq length "$WORK/driven") - 2)) phases in order: $last"

# 4. The tick after that: a pass fails (n8n-smoke-worker.mjs), the cycle goes on.
[[ $(control GET /status | jq -c .last.failedPhases) == '[]' ]] || fail "the good cycle lists failed phases"
wait_calls "[.[$own:][] | select(.call | endswith(\"/end\"))] | length == 2" "a cycle with a failed phase"
last=$(control GET /status | jq -c '.last | {outcome, phasesRun, failedPhases}')
[[ $(jq -c '[.outcome, .failedPhases]' <<<"$last") == '["ok",[{"name":"review-summaries","error":"smoke failure"}]]' ]] || fail "last cycle: $last"
say "PASS a failed phase does not end the cycle: $last"
sleep 2

# 5. A worker with another token: begin answers 401, which must be an error, not a silent skip.
start_worker "$(tr 0-9a-f a-f0-9 <<<"$TOKEN")"
wait_calls 'any(.[]; .status == 401)' "a refused begin"
sleep 5

# 6. What n8n stored: one row per execution with the last of the four end nodes it names.
docker exec -i "$N8N" node --input-type=module - "$TOKEN" >"$WORK/executions.json" 2>"$WORK/cli.log" <<'JS' || { cat "$WORK/cli.log"; fail "reading n8n's database"; }
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('/home/node/.n8n/database.sqlite', { readOnly: true });
const token = process.argv.at(-1);
const holds = (value) => value !== null && (typeof value === 'string' ? value : Buffer.from(value instanceof Uint8Array ? value : String(value)).toString('latin1')).includes(token);
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
const leaks = tables.filter((name) => db.prepare('SELECT * FROM "' + name + '"').all().some((row) => Object.values(row).some(holds)));
const executions = db.prepare('SELECT e.id, e.status, d.data FROM execution_entity e JOIN execution_data d ON d."executionId"=e.id ORDER BY e.id').all()
  .map(({ id, status, data }) => ({ id, status, reached: ['skipped', 'refused', 'end', 'failed phases'].filter((node) => data.includes('"' + node + '":')).slice(-1) }));
console.log(JSON.stringify({ leaks, executions }));
JS
jq -c '.executions[]' "$WORK/executions.json" | sed 's/^/        /'
stored() { jq -e "[.executions[] | select(.status == \"$1\" and .reached[-1:] == [\"$2\"])] | length > 0" "$WORK/executions.json" >/dev/null; }
stored success skipped || fail "no successful execution ended in 'skipped'"
stored success end || fail "no successful execution reached 'end'"
stored error 'failed phases' || fail "the cycle with a failed phase did not end red"
stored error refused || fail "the refused begin did not fail its execution"
say "PASS executions: skipped = success, full cycle = success, failed phase = error, wrong token = error"
[[ $(jq -c .leaks "$WORK/executions.json") == '[]' ]] || fail "the control token is stored in $(jq -c .leaks "$WORK/executions.json")"
say "PASS the token is not in n8n's database"

say "$(memory)"
[[ $(docker exec "$N8N" awk '/^oom_kill /{print $2}' /sys/fs/cgroup/memory.events) == 0 ]] || fail "the kernel killed a process of the n8n container"
say "== n8n smoke passed =="
