#!/usr/bin/env bash
set -euo pipefail

# Antigravity Family Hub — Ubuntu / Debian 原生 systemd 一键部署脚本
INSTALL_DIR="${INSTALL_DIR:-/opt/agy-family-hub}"
RUN_USER="${RUN_USER:-$(whoami)}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if ! command -v python3 >/dev/null 2>&1; then
  echo "未检测到 python3，请先执行: sudo apt-get update && sudo apt-get install -y python3"
  exit 1
fi

echo "==> 创建服务目录: ${INSTALL_DIR}"
sudo mkdir -p "${INSTALL_DIR}/web" "${INSTALL_DIR}/data"
sudo chown -R "${RUN_USER}:${RUN_USER}" "${INSTALL_DIR}"

cp "${REPO_ROOT}/server/app.py" "${INSTALL_DIR}/app.py"
cp "${REPO_ROOT}/server/web/index.html" "${INSTALL_DIR}/web/index.html"

if [ ! -f "${INSTALL_DIR}/config.json" ]; then
  if [ -f "${REPO_ROOT}/server/config.json" ]; then
    cp "${REPO_ROOT}/server/config.json" "${INSTALL_DIR}/config.json"
  else
    cp "${REPO_ROOT}/server/config.example.json" "${INSTALL_DIR}/config.json"
    echo "⚠ 已生成默认配置 ${INSTALL_DIR}/config.json，请修改其中的 dashboardPassword 与成员 token 后重启服务！"
  fi
fi
chmod 600 "${INSTALL_DIR}/config.json"

echo "==> 配置 systemd 服务: agy-family-hub.service"
sudo tee /etc/systemd/system/agy-family-hub.service >/dev/null <<EOF
[Unit]
Description=Antigravity Family Usage Hub
After=network.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${INSTALL_DIR}
ExecStart=/usr/bin/python3 ${INSTALL_DIR}/app.py
Restart=always
RestartSec=3
Environment=FAMILY_HUB_CONFIG=${INSTALL_DIR}/config.json

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now agy-family-hub
sleep 1
sudo systemctl status agy-family-hub --no-pager | head -n 12
echo ""
echo "✅ 部署完成！本地健康检查: $(curl -sS http://127.0.0.1:7870/api/health || true)"
