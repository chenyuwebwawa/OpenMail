#!/usr/bin/env bash
# 仅用于 Git + systemd 部署。永远不提交运行数据。
set -euo pipefail
cd "$(dirname "$0")/.."
mode="${1:-}"
if [[ "$mode" != "--check" && $EUID -ne 0 ]]; then
  echo '请用 root 运行更新，或在管理员后台点击更新' >&2
  exit 1
fi
runner=()
if [[ $EUID -eq 0 ]]; then
  owner="$(stat -c '%U' .git)"
  runner=(runuser -u "$owner" --)
fi
before="$("${runner[@]}" git rev-parse HEAD)"
"${runner[@]}" node --input-type=module - "$mode" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import { checkSource, installSource } from './server/update.js';
import { ROOT, config } from './server/config.js';
const info = await checkSource();
console.log(info);
if (process.argv[2] === '--check' || !info.available) process.exit(0);
await installSource(ROOT, info.latest, { backup: async () => {
  const { db } = await import('./server/db.js');
  const dir = path.join(config.dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  db.prepare('VACUUM INTO ?').run(path.join(dir, 'before-' + Date.now() + '.db'));
  db.close();
} });
NODE
if [[ "$mode" != "--check" && "$before" != "$("${runner[@]}" git rev-parse HEAD)" ]]; then
  systemctl restart openmail
  systemctl --no-pager status openmail
fi
