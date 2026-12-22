// 控制端只接受已检测到的版本号。仓库、分支和可执行文件由部署环境决定。
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, config } from './config.js';

const run = promisify(execFile);
const hash = /^[0-9a-f]{40,64}$/;
const managed = process.env.OM_DOCKER === '1';
const statusFile = path.join(config.dataDir, 'update-status.json');
const requestFile = path.join(config.dataDir, 'update-request.json');
const interval = 6 * 3600_000;
const BUILTIN_LOCALES = new Set(['public/locales/en.json', 'public/locales/zh.json']);
const LEGACY_COMMIT = /^(?:runtime data snapshot\b|Merge (?:branch|remote-tracking branch) ['"]?(?:refs\/remotes\/)?(?:origin\/)?main['"]?(?:\s|$))/i;
let state = { checkedAt: 0 };
let checking;
let applying = false;

function nonInteractiveEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_EDITOR: ':',
    GIT_MERGE_AUTOEDIT: 'no',
  };
}

async function runRaw(cwd, file, args, timeout = 30000) {
  const { stdout } = await run(file, args, {
    cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    env: nonInteractiveEnv(),
  });
  return stdout;
}

export async function command(cwd, file, args, timeout = 30000) {
  return (await runRaw(cwd, file, args, timeout)).trim();
}

function protectedDirs(root = ROOT) {
  const dirs = ['data', 'files', '.env', 'node_modules', '.openmail-backups', '.npm', '.cache', '.config', '.local'];
  for (const dir of [config.dataDir, config.filesDir]) {
    const relative = path.relative(root, dir).split(path.sep).join('/');
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) dirs.push(relative);
  }
  return [...new Set(dirs)];
}

function isProtectedPath(file, dirs) {
  if (!file) return false;
  return dirs.some(d => file === d || file.startsWith(d + '/')) || file.startsWith('.openmail-stage-');
}

function isInstalledLocale(file) {
  return /^public\/locales\/[^/]+\.json$/.test(file) && !BUILTIN_LOCALES.has(file);
}

function formatFileList(files) {
  const preview = files.slice(0, 5).join(', ');
  return files.length > 5 ? `${preview} 等 ${files.length} 个文件` : preview;
}

function dirtyMessage(files) {
  return files?.length
    ? `源码有未提交的修改（${formatFileList(files)}），已停止更新`
    : '源码有未提交的修改，已停止更新';
}

function parseStatusZ(raw) {
  const entries = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    entries.push({ xy, file });
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i++;
  }
  return entries;
}

function parseRawDiffZ(raw) {
  const entries = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const meta = parts[i];
    if (!meta.startsWith(':')) continue;
    const fields = meta.slice(1).split(' ');
    if (fields.length < 5) continue;
    const [, , oldSha, newSha, status] = fields;
    const file = parts[++i];
    if (!file) continue;
    if (status.startsWith('R') || status.startsWith('C')) i++;
    entries.push({ oldSha, newSha, status, file });
  }
  return entries;
}

async function inspectDirty(root, dirs) {
  const excludes = [
    ...dirs.map(d => `:(exclude)${d}`),
    ':(exclude).openmail-stage-*',
  ];
  // 仅检测已追踪源码文件的改动，忽略服务器运行期落在目录内的未追踪缓存/杂项目录（如 .npm/、临时备份目录）。
  const raw = await runRaw(root, 'git', ['-c', 'core.filemode=false', 'status', '--porcelain=v1', '-z', '--untracked-files=no', '--', '.', ...excludes]);
  const entries = parseStatusZ(raw);
  const hasPackageJsonChange = entries.some(e => e.file === 'package.json');
  const lockfileDrifted = !hasPackageJsonChange && entries.some(e => e.file === 'package-lock.json' && e.xy === ' M');
  const dirtyFiles = entries
    .map(e => e.file)
    .filter(f => !isProtectedPath(f, dirs) && !isInstalledLocale(f))
    .filter(f => !(lockfileDrifted && f === 'package-lock.json'));
  return { dirty: dirtyFiles.length > 0, dirtyFiles, lockfileDrifted };
}

async function canRealignLegacy(git, gitRaw, current, expected, dirs) {
  let base;
  try { base = await git('merge-base', current, expected); }
  catch { throw new Error('分支已分叉，已停止更新'); }
  const subjects = (await gitRaw('log', '--format=%s', `${expected}..${current}`)).split(/\r?\n/).filter(Boolean);
  if (!subjects.length || !subjects.every(s => LEGACY_COMMIT.test(s))) {
    throw new Error('分支已分叉，已停止更新');
  }
  const localDiff = parseRawDiffZ(await gitRaw('diff', '--no-renames', '--raw', '-z', base, current));
  const userChanged = localDiff
    .filter(e => !(e.status === 'M' && e.oldSha === e.newSha))
    .map(e => e.file)
    .filter(f => !isProtectedPath(f, dirs) && !isInstalledLocale(f) && f !== 'package-lock.json');
  if (userChanged.length) {
    throw new Error(`分支已分叉，且包含本地源码修改（${formatFileList(userChanged)}），已停止更新`);
  }
  return base;
}

async function checkoutPaths(git, ref, paths) {
  for (let i = 0; i < paths.length; i += 100) {
    const batch = paths.slice(i, i + 100);
    await git('checkout', ref, '--', ...batch);
  }
}

async function realignToExpected(root, git, gitRaw, mergeBase, expected, dirs) {
  const deletedUpstream = (await gitRaw('diff', '--no-renames', '--diff-filter=D', '--name-only', '-z', mergeBase, expected))
    .split('\0')
    .filter(f => f && !isProtectedPath(f, dirs) && !isInstalledLocale(f));
  // 仅移动 HEAD 与索引，绝不改动磁盘上的 data/、files/、.env 与已安装语言包。
  await git('reset', '--mixed', expected);
  const toSync = (await gitRaw('diff', '--no-renames', '--name-only', '-z'))
    .split('\0')
    .filter(f => f && !isProtectedPath(f, dirs) && !isInstalledLocale(f));
  if (toSync.length) await checkoutPaths(git, expected, toSync);
  for (const file of deletedUpstream) {
    await fs.rm(path.join(root, file), { force: true });
  }
}

export async function checkSource(root = ROOT) {
  const dirs = protectedDirs(root);
  const git = (...args) => command(root, 'git', ['-c', 'core.filemode=false', ...args]);
  const current = await git('rev-parse', 'HEAD');
  const branch = await git('symbolic-ref', '--short', 'HEAD');
  if (branch !== 'main') throw new Error('请切换到 main 分支后再更新');
  const latest = (await git('ls-remote', '--exit-code', 'origin', 'refs/heads/main')).split(/\s/)[0];
  if (!hash.test(latest)) throw new Error('无法解析更新版本');
  const { dirty, dirtyFiles, lockfileDrifted } = await inspectDirty(root, dirs);
  return {
    current,
    latest,
    available: current !== latest,
    dirty,
    ...(dirtyFiles.length ? { dirtyFiles } : {}),
    ...(lockfileDrifted ? { lockfileDrifted } : {}),
  };
}

export async function installSource(root, expected, { docker = false, backup } = {}) {
  const dirs = protectedDirs(root);
  const git = (...args) => command(root, 'git', ['-c', 'core.filemode=false', ...args], 120000);
  const gitRaw = (...args) => runRaw(root, 'git', ['-c', 'core.filemode=false', ...args], 120000);
  const info = await checkSource(root);
  if (!info.available || info.latest !== expected) throw new Error('版本已变化，请重新检测');
  if (info.dirty) throw new Error(dirtyMessage(info.dirtyFiles));
  await git('fetch', '--no-tags', 'origin', 'refs/heads/main');
  if (await git('rev-parse', 'FETCH_HEAD') !== expected) throw new Error('远端版本已变化，请重新检测');
  let fastForward = true;
  let mergeBase = info.current;
  try { await git('merge-base', '--is-ancestor', info.current, expected); }
  catch {
    fastForward = false;
    mergeBase = await canRealignLegacy(git, gitRaw, info.current, expected, dirs);
  }
  const changed = (await gitRaw('diff', '--no-renames', '--name-only', '-z', mergeBase, expected)).split('\0').filter(Boolean);
  if (changed.some(f => isProtectedPath(f, dirs))) {
    throw new Error('更新涉及运行目录或配置文件，请手动检查');
  }
  const lockDiffInLegacy = !fastForward && (await gitRaw('diff', '--no-renames', '--name-only', '-z', info.current, expected))
    .split('\0')
    .includes('package-lock.json');
  const stage = await fs.mkdtemp(path.join(root, '.openmail-stage-'));
  let merged = false, moved = false;
  const deps = path.join(root, 'node_modules');
  const old = path.join(stage, 'previous');
  const rebuild = !docker && (
    changed.some(f => ['package-lock.json', 'package.json'].includes(f)) ||
    !!info.lockfileDrifted ||
    lockDiffInLegacy
  );
  try {
    if (rebuild) {
      for (const f of ['package-lock.json', 'package.json']) {
        await fs.writeFile(path.join(stage, f), await gitRaw('show', expected + ':' + f));
      }
      const args = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
      if (process.platform === 'win32') {
        await command(stage, process.execPath, [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args], 600000);
      } else await command(stage, 'npm', args, 600000);
      await fs.mkdir(path.join(stage, 'node_modules'), { recursive: true });
    }
    if (backup) await backup(info.current);
    const recheck = await inspectDirty(root, dirs);
    if (await git('rev-parse', 'HEAD') !== info.current || recheck.dirty) throw new Error('更新期间源码已改变');
    if (fastForward) {
      if (recheck.lockfileDrifted) await git('checkout', '--', 'package-lock.json');
      await git('merge', '--ff-only', expected);
    } else {
      await realignToExpected(root, git, gitRaw, mergeBase, expected, dirs);
    }
    merged = true;
    await git('config', 'core.filemode', 'false').catch(() => {});
    await git('config', 'pull.ff', 'only').catch(() => {});
    if (rebuild) {
      try { await fs.rename(deps, old); moved = true; }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      await fs.rename(path.join(stage, 'node_modules'), deps);
      moved = false;
    }
    return info;
  } catch (err) {
    if (moved) {
      // 还原失败时保留暂存目录，不能删除原来的依赖。
      try { await fs.rename(old, deps); moved = false; } catch {}
    }
    if (merged) {
      if (fastForward) {
        await git('reset', '--keep', info.current).catch(() => {});
      } else {
        await realignToExpected(root, git, gitRaw, expected, info.current, dirs).catch(() => {});
      }
    }
    throw err;
  } finally {
    if (!moved) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

export async function checkUpdates(force = false) {
  if (managed) {
    try {
      const status = JSON.parse(await fs.readFile(statusFile, 'utf8'));
      if (Date.now() - status.heartbeat < 90000) {
        if (force && !status.applying) await fs.writeFile(requestFile, '{"check":true}', { flag: 'wx' }).catch(() => {});
        return { ...status, docker: true };
      }
    } catch {}
    return { error: '请在 Docker 宿主机启动 node scripts/docker-update.mjs', docker: true };
  }
  if (applying || (!force && Date.now() - state.checkedAt < interval)) return { ...state, applying };
  if (!checking) {
    checking = checkSource().then(info => state = { ...info, checkedAt: Date.now() })
      .catch(err => state = { checkedAt: Date.now(), error: err.code ? '更新检测失败，请检查 Git、origin 和网络' : err.message })
      .finally(() => { checking = null; });
  }
  return checking;
}

export function scheduleUpdateChecks() {
  if (managed || process.env.OM_UPDATE_CHECK === 'false') return;
  setTimeout(() => checkUpdates(), 30000).unref();
  setInterval(() => checkUpdates(true), interval).unref();
}

export async function requestUpdate(revision, backup) {
  const info = await checkUpdates();
  if (applying || info.applying) throw new Error('更新正在进行中');
  if (info.dirty) throw new Error(dirtyMessage(info.dirtyFiles));
  if (!info.available || info.latest !== revision || !hash.test(revision)) throw new Error('请重新检测更新后再试');
  if (managed) {
    await backup(info.current);
    await fs.writeFile(requestFile, JSON.stringify({ revision }), { flag: 'wx' });
    return;
  }
  applying = true;
  installSource(ROOT, revision, { backup }).then(() => {
    // systemd / 进程管理器负责拉起服务。直接运行 Node 时启动同目录的替代进程。
    if (!process.env.INVOCATION_ID && process.env.OM_UPDATE_SUPERVISED !== 'true' && !process.env.pm_id) {
      const child = spawn(process.execPath, ['-e', "setTimeout(()=>import('./server/index.js'),2000)"], {
        cwd: ROOT, detached: true, windowsHide: true, stdio: 'ignore',
      });
      child.unref();
    }
    setTimeout(() => process.exit(0), 300);
  }).catch(err => {
    state = { ...info, checkedAt: Date.now(), error: err.code ? '更新失败，请检查 Git 权限、备份目录和依赖安装' : err.message };
    applying = false;
  });
}
