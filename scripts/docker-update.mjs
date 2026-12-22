// 在 Compose 宿主机以已有部署账号运行。容器内不需要 Docker 套接字。
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../server/config.js';
import { command, checkSource, installSource } from '../server/update.js';

export async function dockerUpdater(docker = (...args) => command(ROOT, 'docker', args, 900000)) {
  const compose = (...args) => docker('compose', ...args);
  const image = (await compose('config', '--images', 'openmail')).trim();
  const source = image === 'openmail:latest';

  async function inspect() {
    if (source) return checkSource();
    const tag = await docker('buildx', 'imagetools', 'inspect', image);
    const latest = tag.match(/^Digest:\s+sha256:([a-f0-9]{64})/m)?.[1];
    const container = await compose('ps', '-q', 'openmail');
    const running = await docker('inspect', '--format', '{{.Image}}', container);
    const digests = JSON.parse(await docker('image', 'inspect', '--format', '{{json .RepoDigests}}', running)) || [];
    if (!latest) throw new Error('No image digest');
    const current = digests.find(d => d.endsWith(latest))?.split(':').at(-1) || digests[0]?.split(':').at(-1) || running.split(':').at(-1);
    return { current, latest, available: current !== latest };
  }

  async function apply(revision) {
    const info = await inspect();
    if (revision !== info.latest || !info.available || info.dirty) throw new Error('Stale update');
    if (source) {
      await installSource(ROOT, revision, { docker: true });
      try { await compose('build', 'openmail'); }
      catch (err) { await command(ROOT, 'git', ['reset', '--keep', info.current]); throw err; }
    } else {
      await compose('pull', 'openmail');
      const digests = JSON.parse(await docker('image', 'inspect', '--format', '{{json .RepoDigests}}', image));
      if (!digests.some(d => d.endsWith('@sha256:' + revision))) throw new Error('Image changed during pull');
    }
    await compose('up', '-d', '--no-deps', '--no-build', '--wait', 'openmail');
  }
  return { inspect, apply };
}

async function run() {
  const { inspect, apply } = await dockerUpdater();
  const dir = path.join(ROOT, 'data');
  await fs.mkdir(dir, { recursive: true });
  const statusFile = path.join(dir, 'update-status.json');
  const requestFile = path.join(dir, 'update-request.json');
  let status = {};
  async function publish() {
    const tmp = statusFile + '.tmp';
    await fs.writeFile(tmp, JSON.stringify({ ...status, heartbeat: Date.now() }));
    await fs.rename(tmp, statusFile);
  }

  while (true) {
    let request;
    try {
      const data = await fs.readFile(requestFile, 'utf8');
      request = JSON.parse(data);
      await fs.unlink(requestFile);
    } catch {}
    if (request || !status.checkedAt || Date.now() - status.checkedAt >= 6 * 3600_000) {
      try {
        if (request?.revision) {
          status.applying = true;
          await publish();
          // 构建、拉取期间继续报告状态，页面可持续跟踪重启结果。
          let heartbeat = Promise.resolve();
          const timer = setInterval(() => { heartbeat = heartbeat.then(publish).catch(() => {}); }, 15000);
          try { await apply(request.revision); }
          finally { clearInterval(timer); await heartbeat; }
        }
        status = await inspect();
      } catch { status = { error: 'Docker 更新操作失败，请检查宿主机上的 Git 或镜像源及服务状态' }; }
      status.checkedAt = Date.now();
    }
    await publish();
    await sleep(3000);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run();
