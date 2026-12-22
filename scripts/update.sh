#!/usr/bin/env bash
# 仅用于 Git + systemd 部署。永远不提交运行数据，全程非交互（不会弹出编辑器）。
set -euo pipefail
export GIT_TERMINAL_PROMPT=0
export GIT_MERGE_AUTOEDIT=no
export GIT_EDITOR=:

cd "$(dirname "$0")/.."
mode="${1:-}"
if [[ "$mode" != "--check" && $EUID -ne 0 ]]; then
  echo '请用 root 运行更新，或在管理员后台点击更新' >&2
  exit 1
fi

runner=()
owner="$(stat -c '%U' .git 2>/dev/null || echo root)"
if [[ $EUID -eq 0 && "$owner" != "root" && "$owner" != "UNKNOWN" ]] && id "$owner" >/dev/null 2>&1; then
  runner=(runuser -u "$owner" -- env GIT_TERMINAL_PROMPT=0 GIT_MERGE_AUTOEDIT=no GIT_EDITOR=:)
fi

git_cmd() {
  if [[ ${#runner[@]} -gt 0 ]]; then
    "${runner[@]}" git -c core.filemode=false "$@"
  else
    git -c safe.directory="$(pwd)" -c core.filemode=false "$@"
  fi
}

before="$(git_cmd rev-parse HEAD)"
"${runner[@]}" node --input-type=module - "$mode" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import { checkSource, installSource } from './server/update.js';
import { ROOT, config } from './server/config.js';

try {
  const info = await checkSource();
  console.log(info);
  if (process.argv[2] === '--check') process.exit(0);
  if (!info.available) {
    console.log('已是最新版本，无需更新。');
    process.exit(0);
  }
  await installSource(ROOT, info.latest, { backup: async () => {
    const { db } = await import('./server/db.js');
    const dir = path.join(config.dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    db.prepare('VACUUM INTO ?').run(path.join(dir, 'before-' + Date.now() + '.db'));
    db.close();
  } });
  console.log('更新完成:', info.current.slice(0, 12), '→', info.latest.slice(0, 12));
} catch (err) {
  console.error('更新失败:', err?.message || err);
  process.exit(1);
}
NODE

if [[ "$mode" != "--check" && "$before" != "$(git_cmd rev-parse HEAD)" ]]; then
  if [[ -f data/openmail.db && $EUID -eq 0 ]]; then
    db_owner="$(stat -c '%U:%G' data/openmail.db 2>/dev/null || true)"
    [[ -n "$db_owner" && -d data/backups ]] && chown -R "$db_owner" data/backups 2>/dev/null || true
  fi
  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files openmail.service 2>/dev/null | grep -q '^openmail\.service'; then
    systemctl restart openmail
    systemctl --no-pager status openmail
  fi
fi
