#!/usr/bin/env bash
# One-click installer for WANGverleaf on Tencent Cloud Lighthouse / CVM (Ubuntu 22.04 / 24.04 LTS)
# Usage:
#   sudo ACCESS_PASSWORD="your-strong-password" PORT="5432" bash deploy/tencent-cloud/install-ubuntu.sh
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Please run as root (e.g. sudo bash deploy/tencent-cloud/install-ubuntu.sh)." >&2
  exit 1
fi

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${PORT:-5432}"
ACCESS_PASSWORD="${ACCESS_PASSWORD:-}"
ACCESS_TTL_DAYS="${ACCESS_TTL_DAYS:-7}"
SITE_NAME="${SITE_NAME:-WANGverleaf}"
INSTALL_TEXLIVE="${INSTALL_TEXLIVE:-1}"
ZHIPU_API_KEY="${ZHIPU_API_KEY:-}"
ZHIPU_MODEL="${ZHIPU_MODEL:-glm-5.3-flash}"
INSTALL_PPT_TOOLS="${INSTALL_PPT_TOOLS:-0}"

echo "==> [1/6] Checking Swap (recommended on 2GB/4GB Tencent Cloud instances)..."
if ! swapon --show | grep -q .; then
  if [[ ! -f /swapfile ]]; then
    fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    echo "    Created and enabled 2GB /swapfile."
  fi
else
  echo "    Swap already active."
fi

echo "==> [2/6] Installing system tools (curl, git, poppler-utils for PDF thumbnails, zip/unzip)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates gnupg git build-essential python3 poppler-utils zip unzip

if [[ "$INSTALL_TEXLIVE" == "1" ]]; then
  echo "==> [3/6] Installing TeX Live (XeLaTeX + CJK + IEEE/ACM packages + latexmk)..."
  apt-get install -y \
    latexmk \
    texlive-xetex \
    texlive-luatex \
    texlive-latex-recommended \
    texlive-latex-extra \
    texlive-fonts-recommended \
    texlive-fonts-extra \
    texlive-science \
    texlive-bibtex-extra \
    texlive-publishers \
    texlive-lang-chinese \
    fonts-noto-cjk
else
  echo "==> [3/6] Skipping TeX Live installation (INSTALL_TEXLIVE=0)."
fi

echo "==> [4/6] Ensuring Node.js 24+ is installed..."
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [[ "$NODE_MAJOR" -ge 24 ]]; then
    NEED_NODE=0
    echo "    Found Node.js $(node -v)."
  fi
fi
if [[ "$NEED_NODE" == "1" ]]; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
  echo "    Installed Node.js $(node -v)."
fi

echo "==> [5/6] Installing npm dependencies and building WANGverleaf..."
cd "$APP_DIR"
# Use npmmirror on mainland China Tencent Cloud instances if default registry is slow:
#   NPM_REGISTRY=https://registry.npmmirror.com sudo bash deploy/tencent-cloud/install-ubuntu.sh
if [[ -n "${NPM_REGISTRY:-}" ]]; then
  npm config set registry "$NPM_REGISTRY"
fi
npm ci
npm run build

echo "==> [6/6] Writing config, run.sh, and systemd service..."
mkdir -p "$APP_DIR/data"
if [[ ! -f "$APP_DIR/texlite.config.json" ]]; then
  cp "$APP_DIR/texlite.config.tencent.example.json" "$APP_DIR/texlite.config.json"
  python3 - "$APP_DIR/texlite.config.json" "$PORT" "$SITE_NAME" "$APP_DIR/data" << 'PYEOF'
import json, sys
cfg_path, port, site_name, data_dir = sys.argv[1:5]
cfg = json.load(open(cfg_path, encoding="utf-8"))
cfg["siteName"] = site_name
cfg["server"]["host"] = "0.0.0.0"
cfg["server"]["port"] = int(port)
cfg["storage"]["dataDir"] = data_dir
with open(cfg_path, "w", encoding="utf-8") as f:
    json.dump(cfg, f, indent=2, ensure_ascii=False)
    f.write("\n")
PYEOF
  echo "    Created $APP_DIR/texlite.config.json"
fi

if [[ "$INSTALL_PPT_TOOLS" == "1" ]]; then
  echo "==> [Optional] Installing Claude Code CLI + python-pptx for Multi-Agent Auto-PPT Studio..."
  npm install -g @anthropic-ai/claude-code || true
  python3 -m pip install --break-system-packages python-pptx Pillow 2>/dev/null || python3 -m pip install python-pptx Pillow || true
fi

NODE_BIN="$(command -v node)"
cat << RUNEOF > "$APP_DIR/run.sh"
#!/usr/bin/env bash
set -euo pipefail
cd "$APP_DIR"
export PATH="$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin"
export TEXLITE_CONFIG="$APP_DIR/texlite.config.json"
export TEXLITE_ACCESS_PASSWORD="$ACCESS_PASSWORD"
export TEXLITE_ACCESS_TTL_DAYS="$ACCESS_TTL_DAYS"
export ZHIPU_API_KEY="$ZHIPU_API_KEY"
export ZHIPU_MODEL="$ZHIPU_MODEL"
exec "$NODE_BIN" "$APP_DIR/dist/server/index.js"
RUNEOF
chmod 700 "$APP_DIR/run.sh"

cat << SVCEOF > /etc/systemd/system/wangverleaf.service
[Unit]
Description=WANGverleaf Collaborative LaTeX Workspace
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=$APP_DIR
ExecStart=$APP_DIR/run.sh
Restart=always
RestartSec=3
TimeoutStopSec=15
MemoryMax=1400M
LimitNOFILE=65535
StandardOutput=append:$APP_DIR/server.log
StandardError=append:$APP_DIR/server.log

[Install]
WantedBy=multi-user.target
SVCEOF

systemctl daemon-reload
systemctl enable wangverleaf
systemctl restart wangverleaf
sleep 2
systemctl status wangverleaf --no-pager || true

echo ""
echo "====================================================================="
echo " WANGverleaf is running on port ${PORT}!"
echo " Next step in Tencent Cloud Console:"
echo "   - Lighthouse: 防火墙 (Firewall) -> 添加规则 -> TCP:${PORT}"
echo "   - CVM:        安全组 (Security Group) -> 入站规则 -> TCP:${PORT}"
if [[ -n "$ACCESS_PASSWORD" ]]; then
  echo " Unlock URL: http://<YOUR_TENCENT_CLOUD_PUBLIC_IP>:${PORT}/?pwd=<YOUR_PASSWORD>"
else
  echo " Access URL: http://<YOUR_TENCENT_CLOUD_PUBLIC_IP>:${PORT}/"
fi
echo "====================================================================="
