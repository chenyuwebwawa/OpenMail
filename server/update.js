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
let state = { checkedAt: 0 };
let checking;
let applying = false;

export async function command(cwd, file, args, timeout = 30000) {
  const { stdout } = await run(file, args, {
    cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout.trim();
}

export async function checkSource(root = ROOT) {
  const git = (...args) => command(root, 'git', args);
  const current = await git('rev-parse', 'HEAD');
  const branch = await git('symbolic-ref', '--short', 'HEAD');
  if (branch !== 'main') throw new Error('请切换到 main 分支后再更新');
  const latest = (await git('ls-remote', '--exit-code', 'origin', 'refs/heads/main')).split(/\s/)[0];
  if (!hash.test(latest)) throw new Error('无法解析更新版本');
  const dirty = !!await git('status', '--porcelain', '--', '.', ':(exclude)data', ':(exclude)files', ':(exclude)node_modules', ':(exclude).env', ':(exclude).openmail-stage-*');
  return { current, latest, available: current !== latest, dirty };
}

export async function installSource(root, expected, { docker = false, backup } = {}) {
  const git = (...args) => command(root, 'git', args, 120000);
  const info = await checkSource(root);
  if (!info.available || info.latest !== expected) throw new Error('版本已变化，请重新检测');
  if (info.dirty) throw new Error('源码有未提交的修改，已停止更新');
  await git('fetch', '--no-tags', 'origin', 'refs/heads/main');
  if (await git('rev-parse', 'FETCH_HEAD') !== expected) throw new Error('远端版本已变化，请重新检测');
  try { await git('merge-base', '--is-ancestor', info.current, expected); }
  catch { throw new Error('分支已分叉，已停止更新'); }
  const changed = (await git('diff', '--no-renames', '--name-only', '-z', info.current, expected)).split('\0');
  const protectedDirs = ['data', 'files', '.env', 'node_modules', '.openmail-backups'];
  for (const dir of [config.dataDir, config.filesDir]) {
    const relative = path.relative(root, dir).split(path.sep).join('/');
    if (relative && !relative.startsWith('..')) protectedDirs.push(relative);
  }
  if (changed.some(f => protectedDirs.some(d => f === d || f.startsWith(d + '/')))) {
    throw new Error('更新涉及运行目录或配置文件，请手动检查');
  }
  const stage = await fs.mkdtemp(path.join(root, '.openmail-stage-'));
  let merged = false, moved = false;
  const deps = path.join(root, 'node_modules');
  const old = path.join(stage, 'previous');
  const rebuild = !docker && changed.some(f => ['package-lock.json', 'package.json'].includes(f));
  try {
    if (rebuild) {
      for (const f of ['package-lock.json', 'package.json']) {
        await fs.writeFile(path.join(stage, f), await git('show', expected + ':' + f));
      }
      const args = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
      if (process.platform === 'win32') {
        await command(stage, process.execPath, [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args], 600000);
      } else await command(stage, 'npm', args, 600000);
      await fs.mkdir(path.join(stage, 'node_modules'), { recursive: true });
    }
    if (backup) await backup(info.current);
    if (await git('rev-parse', 'HEAD') !== info.current || (await checkSource(root)).dirty) throw new Error('更新期间源码已改变');
    await git('merge', '--ff-only', expected);
    merged = true;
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
    if (merged) await git('reset', '--keep', info.current);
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
  if (info.dirty || !info.available || info.latest !== revision || !hash.test(revision)) throw new Error('请检查本地修改并重新检测更新');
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
