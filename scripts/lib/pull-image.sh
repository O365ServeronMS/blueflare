# shellcheck shell=bash
# pull_image <image>: make sure <image> is local, pulling it with three attempts, 10 s and 20 s apart.
# A registry hiccup must not fail a test run (Docker Hub answered 502 in CI on 2026-12-16); a bare
# `docker run` pulls once and gives up. Sourced by scripts/verify.sh and scripts/e2e.sh.
pull_image() {
  local image=$1 attempt
  docker image inspect "$image" >/dev/null 2>&1 && return 0
  for attempt in 1 2 3; do
    docker pull -q "$image" >/dev/null && return 0
    echo "docker pull $image failed (attempt $attempt/3)" >&2
    if ((attempt < 3)); then sleep $((attempt * 10)); fi
  done
  return 1
}
