#!/usr/bin/env bash
# Prepares a fresh Amazon Linux 2023 server for AutoDM. Safe to run again.
# Usage, on the server: sudo bash setup.sh [your.domain.com]
# Without a domain, port 80 only answers "ok", to check that the server can be reached.
set -euo pipefail
domain="${1:-}"
[[ -z "$domain" || "$domain" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "Not a domain name: $domain" >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"

dnf install -y -q nodejs22 nodejs22-npm tar gzip
node22="$(command -v node-22 || command -v node)"
"$node22" --version

id autodm &>/dev/null || useradd --system --create-home --home-dir /opt/autodm --shell /sbin/nologin autodm
install -d -o autodm -g autodm -m 755 /opt/autodm /opt/autodm/releases
install -d -o root -g root -m 755 /opt/autodm/bin
ln -sfn "$node22" /opt/autodm/bin/node
install -d -o root -g root -m 700 /etc/autodm

# Caddy: the public web server. It gets and renews the https certificate by itself.
if ! command -v caddy >/dev/null; then
  case "$(uname -m)" in aarch64) arch=arm64 ;; x86_64) arch=amd64 ;; *) echo "Unsupported CPU" >&2; exit 1 ;; esac
  tag="$(curl -fsSL https://api.github.com/repos/caddyserver/caddy/releases/latest | sed -n 's/.*"tag_name": *"v\([0-9.]*\)".*/\1/p' | head -1)"
  [[ -n "$tag" ]] || { echo "Couldn't find the latest Caddy version" >&2; exit 1; }
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  file="caddy_${tag}_linux_${arch}.tar.gz"
  base="https://github.com/caddyserver/caddy/releases/download/v${tag}"
  curl -fsSL -o "$tmp/$file" "$base/$file"
  curl -fsSL -o "$tmp/sums" "$base/caddy_${tag}_checksums.txt"
  (cd "$tmp" && grep " $file\$" sums | sha512sum -c -)
  tar -xzf "$tmp/$file" -C "$tmp" caddy
  install -m 755 "$tmp/caddy" /usr/local/bin/caddy
fi
id caddy &>/dev/null || useradd --system --create-home --home-dir /var/lib/caddy --shell /sbin/nologin caddy
install -d -m 755 /etc/caddy
if [[ -n "$domain" ]]; then
  printf '%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:3000\n}\n' "$domain" > /etc/caddy/Caddyfile
elif [[ ! -f /etc/caddy/Caddyfile ]]; then
  printf ':80 {\n\trespond "ok"\n}\n' > /etc/caddy/Caddyfile
fi

install -m 644 "$here/autodm.service" "$here/caddy.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q --now caddy
systemctl reload caddy
systemctl enable -q autodm # started by deploy/push.sh
echo "Server ready."
