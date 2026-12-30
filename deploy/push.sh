#!/usr/bin/env bash
# Sends the last commit to the server, builds it there and switches over once the build has worked.
# Usage, on your computer: deploy/push.sh ec2-user@SERVER_IP path/to/key.pem
set -euo pipefail
[[ $# -eq 2 ]] || { echo "Usage: deploy/push.sh ec2-user@SERVER_IP path/to/key.pem" >&2; exit 1; }
server="$1"; key="$2"
cd "$(dirname "$0")/.."
release="$(date +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || echo "Note: uncommitted changes are not deployed."
git archive --format=tar.gz HEAD | ssh -i "$key" "$server" "cat > /tmp/autodm-$release.tar.gz"
ssh -i "$key" "$server" "sudo bash -s -- $release" < deploy/release.sh
