#!/usr/bin/env bash
# =============================================================
#  OpenMail 一键安装脚本（Linux 普通服务器）
#
#  远程一键安装:
#    curl -fsSL https://raw.githubusercontent.com/chenyuwebwawa/OpenMail/main/install.sh | bash
#  或下载后执行:
#    bash install.sh [--domain example.com] [--dir /opt/openmail] [--port 3000] [--standard-ports]
#
#  脚本行为：
#    1. 检查/安装 Node.js >= 22
#    2. 拉取源码到安装目录
#    3. 安装依赖 + 生成 .env
#    4. 创建 systemd 服务并启动（含 1024 以下端口绑定能力）
#    5. 打印管理员账号与后续步骤（DNS / 面板 / 语言包）
# =============================================================
set -euo pipefail
export GIT_TERMINAL_PROMPT=0
export GIT_MERGE_AUTOEDIT=no
export GIT_EDITOR=:

REPO_URL="${REPO_URL:-https://github.com/chenyuwebwawa/OpenMail.git}"
INSTALL_DIR="/opt/openmail"
SERVICE_USER="openmail"
DOMAIN=""
HTTP_PORT="3000"
STANDARD_PORTS=false
BRANCH="main"

c_info()  { echo -e "\033[1;34m[INFO]\033[0m $*"; }
c_ok()    { echo -e "\033[1;32m[ OK ]\033[0m $*"; }
c_warn()  { echo -e "\033[1;33m[WARN]\033[0m $*"; }
c_err()   { echo -e "\033[1;31m[FAIL]\033[0m $*"; exit 1; }

# ---------- 参数 ----------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2;;
    --dir) INSTALL_DIR="$2"; shift 2;;
    --port) HTTP_PORT="$2"; shift 2;;
    --standard-ports) STANDARD_PORTS=true; shift;;
    --branch) BRANCH="$2"; shift 2;;
    -h|--help)
      grep '^#' "$0" | head -20; exit 0;;
    *) c_err "未知参数: $1";;
  esac
done

[[ $EUID -eq 0 ]] || c_err "请用 root 运行（sudo bash install.sh）"

echo "=============================================="
echo "   OpenMail 一键安装"
echo "   安装目录 : ${INSTALL_DIR}"
echo "   域名     : ${DOMAIN:-（稍后配置，默认 localhost）}"
echo "   HTTP端口 : ${HTTP_PORT}"
echo "   邮件端口 : $(${STANDARD_PORTS} && echo '标准 25/587/465/143/993/110/995' || echo '开发端口 2525/2587/…')"
echo "=============================================="

# ---------- 1. 系统依赖 ----------
c_info "检查系统依赖…"
if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq curl git ca-certificates >/dev/null
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y -q curl git ca-certificates >/dev/null
elif command -v yum >/dev/null 2>&1; then
  yum install -y -q curl git ca-certificates >/dev/null
else
  c_warn "未识别的包管理器，假设 curl/git/Node 已就绪"
fi

# ---------- 2. Node.js >= 22 ----------
need_node=true
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
  [[ "$NODE_MAJOR" -ge 22 ]] && need_node=false && c_ok "Node.js $(node --version) 已满足"
fi
if $need_node; then
  c_info "安装 Node.js 22.x…"
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - >/dev/null
    dnf install -y -q nodejs >/dev/null
  else
    c_err "请手动安装 Node.js >= 22.5 后重试"
  fi
  c_ok "Node.js $(node --version)"
fi

# ---------- 3. 源码 ----------
if [[ -d "${INSTALL_DIR}/.git" ]]; then
  c_info "已存在目录，安全更新源码（非交互，保护运行数据）…"
  git -C "${INSTALL_DIR}" -c safe.directory="${INSTALL_DIR}" config core.filemode false || true
  git -C "${INSTALL_DIR}" -c safe.directory="${INSTALL_DIR}" config pull.ff only || true
  node --input-type=module - "${INSTALL_DIR}" "${BRANCH}" <<'NODE' || c_warn "源码未自动更新，将继续使用现有代码"
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [root, branch] = process.argv.slice(2);
const BUILTIN_LOCALES = new Set(['public/locales/en.json', 'public/locales/zh.json']);
const LEGACY_COMMIT = /^(?:runtime data snapshot\b|Merge (?:branch|remote-tracking branch) ['"]?(?:refs\/remotes\/)?(?:origin\/)?main['"]?(?:\s|$))/i;
const PROTECTED = ['data', 'files', '.env', 'node_modules', '.openmail-backups', '.npm', '.cache', '.config', '.local'];
const isProtected = f => !!f && (PROTECTED.some(d => f === d || f.startsWith(d + '/')) || f.startsWith('.openmail-stage-'));
const isLocale = f => /^public\/locales\/[^/]+\.json$/.test(f) && !BUILTIN_LOCALES.has(f);
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: ':', GIT_MERGE_AUTOEDIT: 'no' };
const gitRaw = (...args) => execFileSync('git', ['-c', `safe.directory=${root}`, '-c', 'core.filemode=false', ...args], { cwd: root, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
const git = (...args) => gitRaw(...args).trim();

function parseStatusZ(raw) {
  const out = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    out.push({ xy, file: e.slice(3) });
    if (/[RC]/.test(xy)) i++;
  }
  return out;
}

function parseRawDiffZ(raw) {
  const out = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i];
    if (!m.startsWith(':')) continue;
    const f = m.slice(1).split(' ');
    const file = parts[++i];
    if (f.length < 5 || !file) continue;
    if (/^[RC]/.test(f[4])) i++;
    out.push({ oldSha: f[2], newSha: f[3], status: f[4], file });
  }
  return out;
}

const excludes = [...PROTECTED.map(d => `:(exclude)${d}`), ':(exclude).openmail-stage-*'];
const entries = parseStatusZ(gitRaw('status', '--porcelain=v1', '-z', '--untracked-files=no', '--', '.', ...excludes));
const hasPkgJson = entries.some(e => e.file === 'package.json');
const lockDrifted = !hasPkgJson && entries.some(e => e.file === 'package-lock.json' && e.xy === ' M');
const dirty = entries.map(e => e.file).filter(f => !isProtected(f) && !isLocale(f) && !(lockDrifted && f === 'package-lock.json'));
if (dirty.length) {
  console.error('检测到本地源码修改，已跳过自动更新:', dirty.slice(0, 5).join(', '));
  process.exit(1);
}

git('fetch', '--no-tags', 'origin', `refs/heads/${branch}`);
const current = git('rev-parse', 'HEAD');
const expected = git('rev-parse', 'FETCH_HEAD');
if (current === expected) {
  if (lockDrifted) git('checkout', '--', 'package-lock.json');
  console.log(`源码已是最新: ${current.slice(0, 12)}`);
  process.exit(0);
}

let fastForward = true;
try { git('merge-base', '--is-ancestor', current, expected); }
catch { fastForward = false; }

if (fastForward) {
  const changed = gitRaw('diff', '--no-renames', '--name-only', '-z', current, expected).split('\0').filter(Boolean);
  if (changed.some(isProtected)) {
    console.error('更新涉及运行目录或配置文件，已跳过自动更新');
    process.exit(1);
  }
  if (lockDrifted) git('checkout', '--', 'package-lock.json');
  git('merge', '--ff-only', expected);
  console.log(`源码已快进更新: ${current.slice(0, 12)} → ${expected.slice(0, 12)}`);
} else {
  const base = git('merge-base', current, expected);
  const subjects = gitRaw('log', '--format=%s', `${expected}..${current}`).split(/\r?\n/).filter(Boolean);
  if (!subjects.length || !subjects.every(s => LEGACY_COMMIT.test(s))) {
    console.error('分支包含自定义本地提交，已跳过自动更新');
    process.exit(1);
  }
  const userChanged = parseRawDiffZ(gitRaw('diff', '--no-renames', '--raw', '-z', base, current))
    .filter(e => !(e.status === 'M' && e.oldSha === e.newSha))
    .map(e => e.file)
    .filter(f => !isProtected(f) && !isLocale(f) && f !== 'package-lock.json');
  if (userChanged.length) {
    console.error('分支包含本地源码改动，已跳过自动更新:', userChanged.slice(0, 5).join(', '));
    process.exit(1);
  }
  const upstreamChanged = gitRaw('diff', '--no-renames', '--name-only', '-z', base, expected).split('\0').filter(Boolean);
  if (upstreamChanged.some(isProtected)) {
    console.error('更新涉及运行目录或配置文件，已跳过自动更新');
    process.exit(1);
  }
  const deletedUpstream = gitRaw('diff', '--no-renames', '--diff-filter=D', '--name-only', '-z', base, expected)
    .split('\0').filter(f => f && !isProtected(f) && !isLocale(f));
  git('reset', '--mixed', expected);
  const toSync = gitRaw('diff', '--no-renames', '--name-only', '-z')
    .split('\0').filter(f => f && !isProtected(f) && !isLocale(f));
  for (let i = 0; i < toSync.length; i += 100) {
    git('checkout', expected, '--', ...toSync.slice(i, i + 100));
  }
  for (const file of deletedUpstream) fs.rmSync(path.join(root, file), { force: true });
  console.log(`已安全对齐旧快照分支并更新源码: ${current.slice(0, 12)} → ${expected.slice(0, 12)}`);
}
NODE
else
  c_info "克隆源码到 ${INSTALL_DIR} …"
  git clone --depth 1 -b "${BRANCH}" "${REPO_URL}" "${INSTALL_DIR}"
  git -C "${INSTALL_DIR}" config core.filemode false || true
  git -C "${INSTALL_DIR}" config pull.ff only || true
fi
cd "${INSTALL_DIR}"

# ---------- 4. 服务用户 ----------
if ! id "${SERVICE_USER}" >/dev/null 2>&1; then
  c_info "创建系统用户 ${SERVICE_USER}…"
  useradd -r -m -d "${INSTALL_DIR}" -s /usr/sbin/nologin "${SERVICE_USER}" 2>/dev/null || useradd -r -m -s /usr/sbin/nologin "${SERVICE_USER}"
fi
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${INSTALL_DIR}"

# ---------- 5. 依赖 + .env ----------
run_as_service() {
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "${SERVICE_USER}" -- "$@"
  else
    sudo -u "${SERVICE_USER}" "$@"
  fi
}

c_info "安装 npm 依赖（跳过开发依赖）…"
run_as_service npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null

if [[ ! -f .env ]]; then
  c_info "生成 .env …"
  SECRET=$(node -p 'require("crypto").randomBytes(32).toString("hex")')
  SMTP_PORT=2525; SUBMISSION_PORT=2587; SMTPS_PORT=2546
  IMAP_PORT=1143; IMAPS_PORT=1993; POP3_PORT=1110; POP3S_PORT=1995
  if $STANDARD_PORTS; then
    SMTP_PORT=25; SUBMISSION_PORT=587; SMTPS_PORT=465
    IMAP_PORT=143; IMAPS_PORT=993; POP3_PORT=110; POP3S_PORT=995
  fi
  BASE_URL="http://localhost:${HTTP_PORT}"
  [[ -n "$DOMAIN" ]] && BASE_URL="https://mail.${DOMAIN}"
  cat > .env <<EOF
OM_SITE_NAME=OpenMail
OM_PRIMARY_DOMAIN=${DOMAIN:-localhost}
OM_BASE_URL=${BASE_URL}
OM_ADMIN_EMAIL=admin@${DOMAIN:-localhost}
OM_SECRET=${SECRET}
OM_HTTP_PORT=${HTTP_PORT}
OM_SMTP_PORT=${SMTP_PORT}
OM_SUBMISSION_PORT=${SUBMISSION_PORT}
OM_SMTPS_PORT=${SMTPS_PORT}
OM_IMAP_PORT=${IMAP_PORT}
OM_IMAPS_PORT=${IMAPS_PORT}
OM_POP3_PORT=${POP3_PORT}
OM_POP3S_PORT=${POP3S_PORT}
OM_REGISTRATION=true
EOF
  chown "${SERVICE_USER}:${SERVICE_USER}" .env
  chmod 600 .env
  c_ok ".env 已生成（可用编辑器进一步修改）"
fi

# ---------- 6. systemd ----------
c_info "写入 systemd 服务…"
cat > /etc/systemd/system/openmail.service <<EOF
[Unit]
Description=OpenMail Server
After=network.target

[Service]
User=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}
ExecStart=$(command -v node) server/index.js
Restart=always
RestartSec=5
AmbientCapabilities=CAP_NET_BIND_SERVICE
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now openmail
sleep 3
systemctl is-active openmail >/dev/null || { journalctl -u openmail -n 30 --no-pager; c_err "服务启动失败"; }
c_ok "OpenMail 服务已启动（systemd: openmail）"

# ---------- 7. 防火墙提示 ----------
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "active"; then
  c_info "检测到 ufw 已启用，放行端口…"
  $STANDARD_PORTS && ufw allow 25,587,465,143,993,110,995,80,443,${HTTP_PORT}/tcp >/dev/null \
                  || ufw allow 2525,2587,2546,1143,1993,1110,1995,${HTTP_PORT}/tcp >/dev/null
  c_ok "ufw 规则已添加"
fi

# ---------- 8. 语言包 ----------
c_info "安装全部界面语言包（10 种语言）…"
run_as_service node scripts/install-langpacks.mjs --all || c_warn "语言包安装失败，可稍后手动执行 node scripts/install-langpacks.mjs --all"

# ---------- 9. 输出 ----------
ADMIN_CREDS=$(grep -oP '(?<=密码: ).*' "${INSTALL_DIR}/data/admin-credentials.txt" 2>/dev/null || echo "见 ${INSTALL_DIR}/data/admin-credentials.txt")
IP=$(curl -fsS --max-time 3 https://api.ipify.org 2>/dev/null || echo "<服务器IP>")
echo
echo "=============================================="
echo "  🎉 OpenMail 安装完成！"
echo "----------------------------------------------"
echo "  Webmail/管理后台 : http://${IP}:${HTTP_PORT}"
echo "  管理员账号       : admin@${DOMAIN:-localhost}"
echo "  管理员密码       : ${ADMIN_CREDS}"
echo "----------------------------------------------"
echo "  下一步:"
echo "   1. 浏览器打开上面的地址登录管理后台"
echo "   2. 管理后台 → 域名管理: 添加你的域名并按 DNS 配置页设置解析"
$STANDARD_PORTS || echo "   3. 当前为开发端口，公网可用 Nginx/宝塔 反代或加 --standard-ports 重装"
echo "   3. 界面语言: 设置 → 语言（已预装 10 语言包）"
echo "   4. 面板用户: 见 docs/panels/BAOTA.md 与 docs/panels/1PANEL.md"
echo "   5. 生产部署细节: docs/DEPLOYMENT.md"
echo "=============================================="
