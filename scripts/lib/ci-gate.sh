# shellcheck shell=bash
# CI gate for scripts/deploy.sh: the ci.yml run on GitHub for exactly the commit being shipped must
# have passed (backend/OPERATIONS.md "Deploy and rollback"). Sourced, not run.
#
#   ci_gate <full-sha> <is-origin-tip 0|1> [dry 0|1]
#
# Returns 0 when the newest push/workflow_dispatch run of ci.yml for <sha> on main concluded
# `success`, 1 otherwise; the reason (or the run URL on success) is left in CI_GATE_MSG. It never
# exits and guards every command that can fail, so it is safe under `set -euo pipefail`; the caller
# decides what a failure means (`ci_gate … || gate "$CI_GATE_MSG"`). Any doubt fails closed.
#
# A run still queued or in progress is polled every CI_POLL_SECONDS up to CI_WAIT_SECONDS. A commit
# with no run yet is waited for CI_NORUN_SECONDS only when it is the tip of origin/main: GitHub runs
# CI for the head of a push, so a commit pushed together with later ones never gets a run of its own.
# A dry run asks once and never waits.

CI_GH=${CI_GH:-gh}
CI_WORKFLOW=${CI_WORKFLOW:-ci.yml}
CI_WAIT_SECONDS=${CI_WAIT_SECONDS:-900}
CI_POLL_SECONDS=${CI_POLL_SECONDS:-20}
CI_NORUN_SECONDS=${CI_NORUN_SECONDS:-90}
CI_GATE_MSG=
CI_RUN=
CI_ERR=

ci_note() { if declare -F log >/dev/null; then log "$*"; else printf '%s\n' "$*"; fi; }

# ci_latest_run <sha>: CI_RUN="<id>|<status>|<conclusion or ->|<url>" for the newest matching run,
# or empty when there is none. Returns 1 (reason in CI_ERR) when gh or the JSON cannot be read.
ci_latest_run() {
  local sha=$1 json err
  CI_RUN= CI_ERR=
  # --commit only matches a full 40-character SHA; gh 2.46 has no `attempt` field. A re-run keeps
  # its databaseId and reports the newest attempt's status and conclusion. stderr goes to its own
  # file: a warning gh prints there must not corrupt the JSON on stdout.
  err=$(mktemp) || { CI_ERR="mktemp failed"; return 1; }
  if ! json=$(timeout --foreground 60 "$CI_GH" run list --workflow "$CI_WORKFLOW" --commit "$sha" --branch main --limit 20 \
      --json databaseId,status,conclusion,url,createdAt,headSha,event 2>"$err"); then
    CI_ERR="gh run list failed: $(tail -n 1 "$err")"
    rm -f "$err"
    return 1
  fi
  rm -f "$err"
  if ! CI_RUN=$(jq -r --arg sha "$sha" '
      [.[] | select(.headSha == $sha and (.event == "push" or .event == "workflow_dispatch"))]
      | sort_by(.createdAt) | last // empty
      | [(.databaseId | tostring), .status,
         (if (.conclusion // "") == "" then "-" else .conclusion end), .url]
      | join("|")' <<<"$json" 2>/dev/null); then
    CI_RUN=
    CI_ERR="unreadable answer from gh run list: $(head -c 120 <<<"$json")"
    return 1
  fi
}

# ci_failed_jobs <run-id>: names of the jobs that did not succeed, comma separated (best effort).
ci_failed_jobs() {
  local json
  json=$(timeout --foreground 60 "$CI_GH" run view "$1" --json jobs 2>/dev/null) || return 0
  jq -r '[.jobs[]? | select(.conclusion != "success" and .conclusion != "skipped") | .name] | join(", ")' \
    <<<"$json" 2>/dev/null || true
}

ci_gate() {
  local sha=$1 tip=${2:-1} dry=${3:-0} start=$SECONDS noted=-60 id status conclusion url failed
  CI_GATE_MSG=
  if [[ ! $sha =~ ^[0-9a-f]{40}$ ]]; then
    CI_GATE_MSG="ci_gate needs a full 40-character SHA, got '$sha'"
    return 1
  fi
  if ! command -v "$CI_GH" >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
    CI_GATE_MSG="gh or jq is missing: cannot read the CI result for ${sha:0:7} (--skip-ci deploys without it)"
    return 1
  fi
  while :; do
    if ! ci_latest_run "$sha"; then
      CI_GATE_MSG="cannot read the CI result for ${sha:0:7}: $CI_ERR (--skip-ci deploys without it)"
      return 1
    fi
    if [[ -z $CI_RUN ]]; then
      if ((!tip)); then
        CI_GATE_MSG="${sha:0:7} has no ci.yml run of its own (pushed together with later commits, or [skip ci]); deploy the tip of origin/main, or --skip-ci"
        return 1
      fi
      if ((dry)); then
        CI_GATE_MSG="would wait up to ${CI_NORUN_SECONDS}s for the ci.yml run of ${sha:0:7} to appear"
        return 0
      fi
      if ((SECONDS - start >= CI_NORUN_SECONDS)); then
        CI_GATE_MSG="no ci.yml run for ${sha:0:7} on main after ${CI_NORUN_SECONDS}s; check GitHub Actions, or --skip-ci"
        return 1
      fi
    else
      IFS='|' read -r id status conclusion url <<<"$CI_RUN"
      if [[ $status == completed ]]; then
        if [[ $conclusion == success ]]; then
          CI_GATE_MSG="CI success $url"
          return 0
        fi
        failed=$(ci_failed_jobs "$id")
        CI_GATE_MSG="CI $conclusion for ${sha:0:7}${failed:+ (failed: $failed)}: $url; a flaky test: gh run rerun $id --failed, then deploy again"
        return 1
      fi
      if ((dry)); then
        CI_GATE_MSG="would wait up to ${CI_WAIT_SECONDS}s for CI ($status): $url"
        return 0
      fi
      if ((SECONDS - start >= CI_WAIT_SECONDS)); then
        CI_GATE_MSG="CI still $status after ${CI_WAIT_SECONDS}s: $url"
        return 1
      fi
      if ((SECONDS - noted >= 60)); then
        ci_note "CI $status, waiting: $url"
        noted=$SECONDS
      fi
    fi
    sleep "$CI_POLL_SECONDS"
  done
}
