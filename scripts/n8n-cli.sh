#!/usr/bin/env bash
# The n8n CLI on the live n8n (scripts/lib/n8n.sh, n8n_cli), e.g.
#
#   scripts/n8n-cli.sh list:workflow
#   scripts/n8n-cli.sh publish:workflow --id=blueflare-sync-cycle
#   scripts/n8n-cli.sh unpublish:workflow --id=blueflare-sync-cycle
#
# import:workflow reads /workflows (the stack copy of infra/n8n/workflows) and unpublishes what it
# imports: publish again right after it.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/stack.sh"
source "$(dirname "${BASH_SOURCE[0]}")/lib/n8n.sh"
(( $# )) || { sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 2; }
n8n_running || die "$N8N_CONTAINER is not running"
n8n_cli "$@"
