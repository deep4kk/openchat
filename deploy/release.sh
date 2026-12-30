#!/usr/bin/env bash
# Runs on the server, started by push.sh: builds /tmp/autodm-<release>.tar.gz and puts it live.
set -euo pipefail
release="$1"
root=/opt/autodm
dir="$root/releases/$release"
archive="/tmp/autodm-$release.tar.gz"
[[ -f /etc/autodm/env ]] || { echo "Missing /etc/autodm/env" >&2; exit 1; }

install -d -o autodm -g autodm "$dir"
tar -xzf "$archive" -C "$dir" --no-same-owner
chown -R autodm:autodm "$dir"
rm -f "$archive"

# Same user and settings as the running app. The old version keeps running during the build.
as_app() {
  systemd-run --quiet --wait --pipe --collect --uid=autodm --gid=autodm \
    -p WorkingDirectory="$dir" -p EnvironmentFile=/etc/autodm/env \
    -E HOME="$root" -E PATH="$root/bin:/usr/bin:/bin" \
    -E NEXT_TELEMETRY_DISABLED=1 -E CHECKPOINT_DISABLE=1 "$@" < /dev/null
}
as_app npm ci --include=dev --no-audit --no-fund
as_app npm run build
as_app npm run db:push # refuses changes that would lose data

previous="$(readlink "$root/current" || true)"
ln -sfn "$dir" "$root/current"
systemctl restart autodm
for _ in {1..30}; do
  if curl -fs -o /dev/null -m 3 http://127.0.0.1:3000/privacy; then
    echo "Live: $release"
    # Keep the three newest releases.
    ls -1d "$root"/releases/*/ | sort | head -n -3 | xargs -r rm -rf --
    exit 0
  fi
  sleep 1
done
echo "The new version didn't start:" >&2
journalctl -u autodm -n 30 --no-pager >&2
if [[ -n "$previous" ]]; then ln -sfn "$previous" "$root/current"; systemctl restart autodm; echo "Went back to $previous" >&2; fi
exit 1
