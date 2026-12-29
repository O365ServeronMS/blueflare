#!/usr/bin/env bash
# Deploys what .github/workflows/deploy.yml asks for. A user systemd timer runs one tick a minute on the
# VPS, from a checkout of its own (never /home/ubuntu/blueflare). GitHub cannot reach the VPS: a waiting run
# of deploy.yml is only a request that names a commit. scripts/deploy.sh checks the commit again (on
# origin/main, CI green), keeps every gate and rolls back by itself; the outcome goes back as the commit
# status `production`, whose target_url names the run and attempt that asked.
#
# A run started by CI ships only what CI has tested and an image rollback can undo. The rest, and the first
# deploy after a rollback, needs a person: "Run workflow" on GitHub. That is a guard against accidents, not
# against someone who holds the GitHub account.
set -euo pipefail
export LC_ALL=C.UTF-8 GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1
source "$(dirname "${BASH_SOURCE[0]}")/lib/stack.sh"
REPO=${AUTODEPLOY_REPO:-O365ServeronMS/blueflare}
RECORDS=${AUTODEPLOY_STATE:-$HOME/.local/state/blueflare-deploy}   # one file per run and attempt, and its log
WORKER_SECONDS=${AUTODEPLOY_WORKER_SECONDS:-2400}                   # n8n starts a cycle every 15 min
LATER_SECONDS=${AUTODEPLOY_LATER_SECONDS:-1200}                     # how long trouble may take to pass by itself

# needs_person <rev> <rev>: of what changed, the files an image rollback does not undo, or that change the safety net itself
# (CI, the deploy tools, the backup, a test that goes away, a lower coverage baseline, what a job may write or delete by
# itself): a migration first, then one other, then how many more. A moved test counts as gone. An unknown path under
# infra/, scripts/ or .github/ counts as one.
needs_person() {
  local list status f migration= other= n=0
  list=$(git -c core.quotePath=false diff --no-renames --name-status "$1" "$2") || return
  while IFS=$'\t' read -r status f; do
    case $status:$f in
      *.md) continue ;;
      D:*.test.*|D:*.spec.*|D:backend/test/*|D:frontend/test/*|D:frontend/e2e/*) ;;
      ?:*.test.mjs|?:infra/cloudflare/*|?:scripts/stress/*|?:scripts/latency-bench.mjs|?:scripts/worker-cycle-stats.mjs|?:scripts/cf-apply-cache-rules.sh) continue ;;
      ?:backend/migrations/*) ;;
      ?:coverage-baseline.json) if ! lowered "$1" "$2"; then continue; fi ;;
      ?:backend/src/config.js) if ! new_limit "$1" "$2"; then continue; fi ;;
      ?:frontend/*|?:backend/*|?:.gitignore|?:.nvmrc|:) continue ;;
    esac
    n=$((n + 1))
    if [[ $f == backend/migrations/* ]]; then migration=${migration:-$f}; else other=${other:-$f}; fi
  done <<<"$list"
  if [[ -n $migration ]]; then n=$((n - 1)); fi
  if [[ -n $other ]]; then n=$((n - 1)); fi
  printf '%s' "$migration${migration:+${other:+, }}$other"
  if (( n )); then printf ' và %s file khác' "$n"; fi
}
# lowered <rev> <rev>: did a number of the coverage baseline go down or away? Yes too when the new file cannot be read.
lowered() {
  git cat-file -e "$1:coverage-baseline.json" 2>/dev/null || return 1
  ! jq -en --slurpfile old <(git show "$1:coverage-baseline.json") --slurpfile new <(git show "$2:coverage-baseline.json" 2>/dev/null) \
    '[$old | paths(type == "number")] | all(. as $at | ($new | getpath($at)) as $n | $n != null and $n >= ($old | getpath($at)))' >/dev/null 2>&1
}
# new_limit <rev> <rev>: did a line change that sets the default of a *_MODE or a *_PER_DAY?
new_limit() { grep -qE "^[-+].*\\('[A-Z0-9_]+_(MODE|PER_DAY)'" <<<"$(git diff -U0 "$1" "$2" -- backend/src/config.js)"; }
# by_hand < files: "; còn phải áp tay: <file>" for the first one that no deploy applies, only copies.
by_hand() { awk '/^infra\/(cloudflare\/|systemd\/|scripts\/bootstrap-vps\.sh$)/ && !n++ {print "; còn phải áp tay: " $0}'; }
# changed <rev> <rev>: the files, one a line. A file that moved is two; a name with accents is not put in quotes.
changed() { git -c core.quotePath=false diff --no-renames --name-only "$1" "$2"; }
# only_docs <rev> <rev>: is what they ship the same?
only_docs() { git diff --quiet "$1" "$2" -- . ':!*.md' 2>/dev/null; }
get() { key_get "$RECORDS/$1" "$2"; }
put() { local key=$1; shift; printf '%s\n' "$@" >>"$RECORDS/$key"; }

# github <gh api arguments>: one request; $code is the HTTP status, $body the answer, $etag its mark. After a refusal
# or a failure the next one waits as long as GitHub says, else 1, 2, 4 ... minutes (30 at most when it refused, 8 when it
# is down). An account that asks on regardless is what GitHub blocks.
github() {
  local head now wait tries most=480 rc=0
  code='' body='' etag='' now=$(date +%s) wait=$(get .github until)
  (( now >= ${wait:-0} )) || return 1
  body=$(timeout 60 gh api -i "$@" 2>"$RECORDS/.error") || rc=$?
  head=$(sed '/^\r*$/q' <<<"$body") body=$(sed '1,/^\r*$/d' <<<"$body")
  field() { sed -nE "s/^$1: *([^\r]*)\r*$/\1/Ip" <<<"$head" | tail -n 1; }
  code=$(sed -nE '1s,^HTTP/[0-9.]+ ([0-9]{3}).*,\1,p' <<<"$head") etag=$(field etag)
  case $code/$rc in
    2??/0|304/*) rm -f "$RECORDS/.github"; return 0 ;;   # gh calls a 304 an error; a 200 cut short is one
    422/*) return 1 ;;   # this one request is wrong, GitHub is fine
    4??/*) most=1800 ;;
  esac
  wait=$(field retry-after) tries=$(( $(get .github tries) + 1 ))
  if [[ -z $wait && $(field x-ratelimit-remaining) == 0 ]]; then wait=$(( $(field x-ratelimit-reset) - now )); fi
  if [[ ! $wait =~ ^[0-9]+$ ]]; then wait=$(( tries > 5 ? most : 30 << tries )); wait=$(( wait < most ? wait : most )); fi
  printf 'until=%s\ntries=%s\n' $((now + wait)) "$tries" >"$RECORDS/.github"
  log "GitHub: ${code:-no answer} $(tail -n 1 "$RECORDS/.error"); the next request in $wait s"
  return 1
}

# poll: the runs of deploy.yml that wait now, newest first, into $runs. As long as there is none GitHub answers 304, and
# it does not count such a request. Every ten minutes the question is asked in full.
poll() {
  local known=()
  if [[ -n $(find "$RECORDS/.idle" -mmin -10 2>/dev/null) ]]; then known=(-H "If-None-Match: $(<"$RECORDS/.idle")"); fi
  github ${known[@]+"${known[@]}"} "repos/$REPO/actions/workflows/deploy.yml/runs?status=in_progress&per_page=20" \
    --jq '.workflow_runs | map(select(.event == "workflow_run" or .event == "workflow_dispatch")) | sort_by(.created_at) | reverse | .[] | [.id, .run_attempt, .event, (.run_started_at // .created_at | fromdateiso8601), .display_title] | @tsv' || return 1
  runs=$body
  if [[ $code == 304 ]]; then return 0; fi
  if [[ -z $runs && -n $etag ]]; then printf '%s\n' "$etag" >"$RECORDS/.idle"; else rm -f "$RECORDS/.idle"; fi
}

# post <key> <state> <text>. Public: fixed text, check names and deploy.sh's own ABORT line only. GitHub takes 140
# characters; should it ever count bytes, 46 characters always fit.
post() {
  local call=(-X POST "repos/$REPO/statuses/$(get "$1" sha)" -f context=production -f state="$2" \
    -f target_url="https://github.com/$REPO/actions/runs/${1%.*}/attempts/${1#*.}")
  github "${call[@]}" -f description="${3:0:138}" && return 0
  [[ $code == 422 ]] && github "${call[@]}" -f description="${3:0:46}"
}
# finish <key> <state> <text>: written down first, so an answer GitHub did not take is sent on a later tick.
finish() {
  put "$1" "state=$2" "text=$3" phase=answer
  log "$1 $2: $3"
  if post "$1" "$2" "$3"; then put "$1" phase=done; else log "$1: GitHub did not take the answer; later"; fi
}
# passed <key> <how it was checked> [new phases] [old phases]: the version stays. What failed before it and still does is
# said, in red: a run that says "đang chạy trên" closes the open issues, and nobody would hear of it. So are worker phases
# that began to fail: a provider that is down does that too, so they are no reason to go back. While one goes on failing
# the runs are green, or that provider would turn every deploy red, but they close nothing.
passed() {
  local still note
  still=$(get "$1" still) note=$(get "$1" note)
  if [[ -n ${3:-} ]]; then finish "$1" failure "bước worker mới lỗi: $3; đã deploy và vẫn đang chạy${still:+; vẫn lỗi như trước: $still}$note. Xem Telegram hoặc log worker"
  elif [[ -n $still ]]; then finish "$1" failure "đã deploy, nhưng vẫn lỗi như trước: $still$note"
  elif [[ -n ${4:-} ]]; then finish "$1" success "đã deploy, $2; bước worker vẫn lỗi như trước: $4$note"
  else finish "$1" success "đang chạy trên phim.bluesia.net, $2$note"; fi
}

# worker_trouble: empty when the worker is fine, else "worker", or "API" when it cannot be asked. The heartbeat names the
# last success only between two cycles; while one runs it names its start, and after a restart only the time of that.
# After a rollback the worker put back goes on from the streak of the version taken off: that is no trouble of its own
# until it has failed a cycle too.
worker_trouble() {
  local back=false
  if [[ -e $HOLD_FILE ]]; then back=true; fi
  curl -s --max-time 15 http://127.0.0.1:3200/api/health | jq -r --argjson max "$WORKER_SECONDS" --argjson back "$back" '.worker.heartbeat
    | ((.last_success_at // .last_cycle_started_at // .updated_at // "1970-01-01T00:00:00Z") | sub("\\.[0-9]+"; "") | fromdateiso8601) as $sign
    | if now - $sign > $max or ((.failure_streak // 0) > 1 and ($back and (.status == "starting" or .status == "running") | not)) then "worker" else empty end' 2>/dev/null || echo API
}
# failed_phases < api/health: the phases that failed in the worker's last complete cycle, one a line. They become public text.
failed_phases() { jq -r '.worker.heartbeat.failed_phases // [] | .[]' 2>/dev/null | grep -xE '[a-z0-9-]+' || true; }
# names <phase...>: "a, b, c và N bước khác".
names() {
  printf '%s' "${1:-}" "${2:+, $2}" "${3:+, $3}"
  if (( $# > 3 )); then printf ' và %s bước khác' $(( $# - 3 )); fi
}
# images: "frontend=<id> api=<id> ...", what each container runs.
images() { local s; for s in "${BUILT_SERVICES[@]}"; do printf '%s=%s ' "$s" "$(run_id "$s")"; done; }
# prev_images <service...>: the images rollback.sh would go back to.
prev_images() { local s; for s in "$@"; do printf '%s ' "$(img_id "blueflare-$s:prev")"; done; }
# restarts <service...>: "api=0 worker=0", how often Docker had to start each of them again.
restarts() { docker inspect --format '{{.Name}}={{.RestartCount}}' "${@/#/blueflare-}" 2>/dev/null | sed 's,^/blueflare-,,' | tr '\n' ' ' || true; }

# replaced <key>: 0 when the worker that this deploy started is gone; mostly the answer is given then. Its image tells, not
# .last-deploy: a later deploy may have built nothing, and a rollback that was cut off has not been written down.
replaced() {
  local key=$1 now rev sha other
  now=$(run_id worker) rev=$(state_get rev) sha=$(get "$key" sha)
  if [[ -z $now || $now == "$(get "$key" worker)" ]]; then
    # Back again, because the version that had taken its place was rolled back: the watch starts over.
    if [[ -n $(get "$key" away) ]]; then put "$key" away= cycle= "since=$(date +%s)"; fi
    return 1
  fi
  if [[ $(get "$key" phase) == undoing && $now == "$(get "$key" before)" ]]; then return 1; fi   # by undo itself
  for other in "$RECORDS"/*.*; do   # is the version that took its place still watched?
    other=${other##*/}
    if [[ $other != *.log && $(get "$other" worker) == "$now" && $(get "$other" phase) =~ ^(worker|undoing)$ ]]; then put "$key" away=1; return 0; fi
  done
  if [[ $rev == "$sha" ]]; then hold "$sha"; finish "$key" failure "CẦN XEM NGAY: container bị thay ngoài deploy, chưa rõ site chạy bản nào. Bấm Run workflow để deploy lại"
  elif git merge-base --is-ancestor "$sha" "$rev" 2>/dev/null; then finish "$key" success "web đạt; bản mới hơn đã thay trước khi worker chạy xong chu kỳ đầu"
  else finish "$key" failure "đã bị lùi bằng tay trước khi worker chạy xong chu kỳ đầu"; fi
}

# watch_worker <key>: the web part passed; the version is good once its worker has finished a cycle.
watch_worker() {
  local key=$1 since health cycle r why= was new=() old=()
  if replaced "$key"; then return 0; fi
  since=$(get "$key" since)
  for r in $(restarts $(get "$key" watched)); do
    if [[ " $(get "$key" restarts) " != *" $r "* && $r != *=0 ]]; then why="${r%=*} tự khởi động lại"; fi
  done
  health=$(curl -s --max-time 15 http://127.0.0.1:3200/api/health || true)
  # Done when it says so; or, should no tick fall between two cycles, when the next one has begun and none was cut off.
  cycle=$(jq -r '.worker.heartbeat | select(.failure_streak == 0) | .last_cycle_started_at // empty' <<<"$health" 2>/dev/null || true)
  if [[ -n $why ]]; then :
  elif [[ -n $cycle && -n $(get "$key" cycle) && $cycle != "$(get "$key" cycle)" ]] || jq -e --argjson t "$since" '.worker.heartbeat | .failure_streak == 0 and ((.last_success_at // "1970-01-01T00:00:00Z") | sub("\\.[0-9]+"; "") | fromdateiso8601) > $t' <<<"$health" >/dev/null 2>&1; then
    was=" $(get "$key" phases) "
    for r in $(failed_phases <<<"$health"); do if [[ $was == *" $r "* ]]; then old+=("$r"); else new+=("$r"); fi; done
    passed "$key" "đã kiểm cả chu kỳ worker đầu tiên" "$(names ${new[@]+"${new[@]}"})" "$(names ${old[@]+"${old[@]}"})"; return 0
  # The streak goes on across a restart: only what came since the deploy is about this version.
  elif jq -e --argjson before "$(get "$key" streak | grep -xE '[0-9]+' || echo 0)" '.worker.heartbeat | .status == "failed" or .failure_streak - $before >= 2' <<<"$health" >/dev/null 2>&1; then why="chu kỳ worker bị ngắt"
  elif (( $(date +%s) - since > WORKER_SECONDS )); then why="worker không hoàn thành chu kỳ nào"
  else
    if [[ -n $cycle && -z $(get "$key" cycle) ]]; then put "$key" "cycle=$cycle"; fi
    return 0
  fi
  if [[ -n $(get "$key" trouble) ]]; then finish "$key" failure "$why, nhưng worker đã lỗi từ trước deploy nên không lùi"; return 0; fi
  put "$key" "why=$why" phase=undoing
  undo "$key"
}

# undo <key>: back to the images from before this deploy. Cut off, it goes on here on the next tick.
undo() {
  local key=$1 sha live why services rc=0
  if replaced "$key"; then return 0; fi
  sha=$(get "$key" sha) live=$(get "$key" live) why=$(get "$key" why)
  read -ra services <<<"$(get "$key" services)"
  if (( ${#services[@]} == 0 )); then finish "$key" failure "CẦN XEM NGAY: $why. Chỉ đổi compose.yml nên không tự lùi: Revert rồi bấm Run workflow"; return 0; fi
  # Another deploy since then left its own images as :prev.
  if [[ $(prev_images "${services[@]}") != "$(get "$key" prev)" ]]; then finish "$key" failure "CẦN XEM NGAY: $why, không tự lùi được vì ảnh của bản trước không còn"; return 0; fi
  ( deploy_lock
    [[ $(prev_images "${services[@]}") == "$(get "$key" prev)" ]] || exit 75
    BLUEFLARE_DEPLOY_LOCKED=1 scripts/rollback.sh "${services[@]}" ) >>"$RECORDS/$key.log" 2>&1 || rc=$?
  case $rc in
    75) ;;   # somebody deploys right now: the next tick looks again
    0) if ! git diff --quiet "$live" "$sha" -- infra/compose.yml; then why+=" (compose.yml vẫn là bản mới)"; fi
       finish "$key" failure "đã lùi về ${live:0:7}, site ổn. Lỗi: $why" ;;
    *) finish "$key" failure "CẦN XEM NGAY: $why, và lùi về bản cũ không thành công" ;;
  esac
}

main() {
  local code body etag runs live held id attempt event asked title sha key file why rc reason how watching= note args trouble health was images still services
  cd "$ROOT"
  # The checkout below moves main and drops local files. Only the clone made for this carries the mark.
  [[ -e .git/blueflare-autodeploy ]] || die "$ROOT is not the autodeploy clone"
  mkdir -p "$RECORDS"
  exec 8>"$RECORDS/.lock"; flock -n 8 || exit 0

  for file in "$RECORDS"/*.*; do
    key=${file##*/}
    [[ $key =~ ^[0-9]+\.[0-9]+$ ]] || continue
    case $(get "$key" phase) in
      deploying) hold "$(get "$key" sha)"; finish "$key" failure "CẦN XEM NGAY: VPS bị ngắt giữa lúc deploy, chưa rõ site chạy bản nào. Bấm Run workflow để deploy lại" ;;
      answer) if [[ -n $(find "$file" -mmin +120) ]]; then log "$key: nobody waits for the answer any more"; put "$key" phase=done   # the run ends after 100 min
              elif post "$key" "$(get "$key" state)" "$(get "$key" text)"; then put "$key" phase=done; fi ;;
      worker) watch_worker "$key" ;;
      undoing) undo "$key" ;;
    esac
    case $(get "$key" phase) in worker|undoing) watching=1 ;; esac
  done
  find "$RECORDS" -type f -mtime +30 -delete

  poll || return 0
  while IFS=$'\t' read -r id attempt event asked title; do
    [[ $id =~ ^[0-9]+$ && $attempt =~ ^[0-9]+$ && $asked =~ ^[0-9]+$ && $title =~ ^deploy\ ([0-9a-f]{40})$ ]] || continue
    sha=${BASH_REMATCH[1]} key=$id.$attempt
    case $(get "$key" phase) in ''|waiting) ;; *) continue ;; esac
    timeout 120 git fetch -q origin main 8>&- || { log "git fetch failed; next tick"; return 0; }
    live=$(state_get rev) held=$(key_get "$HOLD_FILE" rev) why=
    [[ -e $RECORDS/$key ]] || put "$key" "sha=$sha"
    if ! git merge-base --is-ancestor "$sha" origin/main 2>/dev/null; then why="commit không nằm trên main"
    elif [[ -z $live ]] || ! git cat-file -e "$live^{commit}" 2>/dev/null; then why="không rõ bản đang chạy; deploy tay một lần trên VPS"
    elif [[ $live != "$sha" ]] && git merge-base --is-ancestor "$sha" "$live"; then
      finish "$key" success "đã nằm trong bản đang chạy ${live:0:7}"; continue
    elif ! git merge-base --is-ancestor "$live" "$sha"; then why="main bị viết lại, không chứa bản đang chạy ${live:0:7}"
    elif [[ $event == workflow_dispatch ]]; then
      # Pressed twice: the second press is no word about what the first one led to.
      if [[ -n $held && $asked -le $(stat -c %Y "$HOLD_FILE") ]] && only_docs "$held" "$sha"; then why="bản này đã phải lùi sau lúc bạn bấm. Vẫn muốn thử lại thì bấm Run workflow lần nữa"; fi
    elif ! git diff --quiet "$live" "$sha"; then   # a revert to what runs may go by itself
      file=$(needs_person "$live" "$sha")
      if [[ -e $HOLD_FILE ]]; then why="lần trước đã phải lùi bản. Bấm Run workflow (deploy) khi đã sửa"
      elif [[ -n $file ]]; then why="cần bạn bấm Run workflow: có $file"; fi
    fi
    if [[ -n $why ]]; then finish "$key" failure "$why"; continue; fi
    # The next deploy makes the running version :prev, so it waits until that one's worker is known to be good. Not
    # when a person asked for other code: that may be the fix of what runs now.
    if [[ -n $watching ]] && { [[ $event != workflow_dispatch ]] || only_docs "$live" "$sha"; }; then
      if [[ -z $(get "$key" phase) ]]; then post "$key" pending "VPS đã nhận, đang chờ worker của bản trước" || return 0; put "$key" phase=waiting; fi
      continue
    fi

    # GitHub shows that the VPS is there; without this the waiting job gives up early.
    if [[ -z $(get "$key" phase) ]]; then post "$key" pending "VPS đã nhận, đang deploy" || return 0; fi
    health=$(curl -s --max-time 15 http://127.0.0.1:3200/api/health || true)
    trouble=$(worker_trouble) images=$(images) was=$(docker inspect --format '{{.Id}}' blueflare-worker 2>/dev/null || true)
    put "$key" phase=deploying "live=$live" "trouble=$trouble" "phases=$(failed_phases <<<"$health" | tr '\n' ' ')" \
      "streak=$(jq -r '.worker.heartbeat.failure_streak // 0' <<<"$health" 2>/dev/null || true)" "before=$(run_id worker)" \
      "note=$(changed "$live" "$sha" | by_hand)"
    args=()
    # A person asked: the commit may be what repairs a site that is down.
    if [[ $event == workflow_dispatch ]]; then args=(--fix); fi
    git checkout -q -f -B main "$sha"
    git clean -ffdxq
    ( umask 077; : >"$RECORDS/$key.log" )
    rc=0; scripts/deploy.sh ${args[@]+"${args[@]}"} >"$RECORDS/$key.log" 2>&1 8>&- || rc=$?
    reason=$(sed -n 's/^ABORT: //p' "$RECORDS/$key.log" | tail -n 1)
    why=$(sed -n 's/^REGRESSED: //p' "$RECORDS/$key.log" | tail -n 1)
    still=$(sed -n 's/^STILL FAILING: //p' "$RECORDS/$key.log" | tail -n 1)
    how="đã kiểm sau deploy"
    if (( rc == 0 )) && ! grep -q 'production check, after' "$RECORDS/$key.log"; then   # nothing had to change; green still means checked
      how="đã kiểm, không có gì phải build"
      echo "production check, after" >>"$RECORDS/$key.log"
      if ! prod_check "$RECORDS/.check.json" >>"$RECORDS/$key.log" 2>&1 || ! still=$(prod_failing "$RECORDS/.check.json"); then rc=75 reason="the production check could not run"; fi
    fi
    # The browser part needs memory to spare and the image of scripts/e2e.sh; without it the pages were only read.
    if grep -q '^SKIP browser' <<<"$(sed '1,/production check, after/d' "$RECORDS/$key.log")"; then put "$key" "note=$(get "$key" note); chưa mở thử bằng trình duyệt"; fi
    case $rc in
      0) if [[ $event == workflow_dispatch ]]; then rm -f "$HOLD_FILE"; fi   # deploy.sh leaves it when the rev is not new
         if [[ $(docker inspect --format '{{.Id}}' blueflare-worker 2>/dev/null || true) != "$was" ]]; then   # by its code or by compose.yml
           services=()   # what this deploy built; .last-deploy may still name what the one before did
           for file in $(images); do [[ " $images " == *" $file "* ]] || services+=("${file%=*}"); done
           file=${services[*]:-frontend api worker}
           put "$key" "since=$(date +%s)" "worker=$(run_id worker)" "services=${services[*]}" "prev=$(prev_images ${services[@]+"${services[@]}"})" \
             "watched=$file" "restarts=$(restarts $file)" "still=$still" phase=worker
           post "$key" pending "web đạt, đang chờ worker chạy xong chu kỳ đầu (tối đa 40 phút)" || true
         else
           put "$key" "still=$still${trouble:+${still:+, }$trouble}"
           passed "$key" "$how" "" "$(names $(get "$key" phases))"
         fi ;;
      75) if [[ -z $(get "$key" later) ]]; then put "$key" "later=$(date +%s)"; fi   # nothing changed, the run still waits
          if (( $(date +%s) - $(get "$key" later) > LATER_SECONDS )); then
            if [[ $(state_get rev) == "$sha" ]]; then finish "$key" failure "đã deploy, nhưng không kiểm được: $reason"
            else finish "$key" failure "chưa deploy, site giữ nguyên: $reason"; fi
          else put "$key" phase=waiting; log "$key later: $reason"; fi ;;
      10) finish "$key" failure "đã lùi về ${live:0:7}, site ổn. Lỗi: ${why:-không qua kiểm tra sức khoẻ}" ;;
      11) finish "$key" failure "SITE ĐANG LỖI, lùi về ${live:0:7} vẫn hỏng: ${why:-không qua kiểm tra sức khoẻ}" ;;
      *) if [[ $rc != 1 || -z $reason ]]; then
           # It died on the way: the containers may already be the new ones, and nothing has checked them.
           hold "$sha"; finish "$key" failure "CẦN XEM NGAY: deploy.sh dừng bất thường, chưa rõ site chạy bản nào. Bấm Run workflow để deploy lại"
         elif [[ $(state_get rev) == "$sha" && $reason == "n8n "* ]]; then finish "$key" failure "đã deploy, riêng phần n8n lỗi: $reason"
         else finish "$key" failure "chưa deploy, site giữ nguyên: $reason"; fi ;;
    esac
    return 0   # one deploy a tick
  done <<<"$runs"
}
main "$@"
