// 独立临时库和本机随机端口，不需要先运行 npm start。
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import express from 'express';
import nodemailer from 'nodemailer';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmail-flow-'));
Object.assign(process.env, {
  OM_DATA_DIR: dir, OM_FILES_DIR: path.join(dir, 'files'), OM_SECRET: 'local-test',
  OM_SMTP_PORT: '0', OM_SUBMISSION_PORT: '0', OM_SMTPS_PORT: '0',
  OM_TLS_CERT: '', OM_TLS_KEY: '', OM_SMTP_MAX_SIZE: '26214400',
  OM_ANTISPAM: 'true', OM_SPAM_SCORE: '5',
});
const { db, q } = await import('../server/db.js');
const { generateDkimKeys } = await import('../server/util/crypto.js');
const { createSession } = await import('../server/util/auth.js');
const { processInbound } = await import('../server/mail/delivery.js');
const { storeMessage, ensureSystemFolders, deleteForever, getOrCreateCustomFolder } = await import('../server/mail/mailstore.js');
const { cleanAttachments } = await import('../server/mail/storage.js');
const { startSMTPServers } = await import('../server/smtp.js');
const app = express();
app.use(express.json());
for (const route of ['mail', 'settings', 'admin']) app.use('/api', (await import('../server/routes/' + route + '.js')).default);
app.use((await import('../server/routes/dav.js')).default);

const keys = generateDkimKeys();
const records = {
  'example.org': 'v=spf1 ip4:192.0.2.10 -all',
  '_dmarc.example.org': 'v=DMARC1; p=quarantine',
  'test._domainkey.example.org': 'v=DKIM1; k=rsa; p=' + keys.publicKey,
};
mock.method(dns.promises, 'resolve', async (name, type) => {
  if (type === 'TXT' && records[name]) return [[records[name]]];
  throw Object.assign(new Error('offline'), { code: 'ENOTFOUND' });
});

const host = '127.0.0.1';
const web = app.listen(0, host);
const servers = startSMTPServers(host);
after(async () => {
  await Promise.all([web, ...servers].map(s => new Promise(resolve => s.close(resolve))));
  mock.restoreAll();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
await Promise.all([web, ...servers.map(s => s.server)].map(s => s.listening ? null : once(s, 'listening')));
const mxPort = servers[0].server.address().port;
const client = nodemailer.createTransport({ host, port: mxPort, ignoreTLS: true });
const users = ['admin', 'alice', 'bob'].map(name => {
  const address = name + '@localhost';
  const id = q.run("INSERT INTO users(address, password_hash, role, created_at) VALUES(?, '-', ?, 1)", address, name === 'admin' ? 'admin' : 'user').lastInsertRowid;
  ensureSystemFolders(id);
  return { id, address, token: createSession(id).token };
});
const [admin, alice, bob] = users;
async function api(user, method, url, body, expected = 200) {
  const res = await fetch('http://127.0.0.1:' + web.address().port + '/api' + url, {
    method, headers: { Authorization: 'Bearer ' + user.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  assert.equal(res.status, expected, JSON.stringify(data).slice(0, 200));
  return data;
}

function folderOf(id) {
  return q.get('SELECT f.type FROM messages m JOIN folders f ON m.folder_id = f.id WHERE m.id = ?', id).type;
}

test('真实签名和模拟 DNS 校验 SPF、DKIM、DMARC，缺失签名与失败分开显示', async () => {
  const transport = nodemailer.createTransport({
    streamTransport: true, buffer: true, newline: 'windows',
    dkim: { domainName: 'example.org', keySelector: 'test', privateKey: keys.privateKey },
  });
  const sender = 'sender@example.org';
  const { message: raw } = await transport.sendMail({
    from: sender, to: alice.address, subject: 'Meeting', text: 'Hello',
    references: ['<a@example.org>', '<b@example.org>'],
  });
  const deliver = (data, remoteIp) => processInbound({ sender, rcptTo: [alice.address], raw: data, remoteIp, helo: 'mx.example.org' });
  const good = await deliver(raw, '192.0.2.10');
  assert.equal(good.results[0].ok, true);
  assert.equal(good.meta.authResults, 'spf=pass dkim=pass (example.org) dmarc=pass');
  assert.equal(good.meta.spamScore, 0);
  assert.equal(good.meta.references, '<a@example.org> <b@example.org>');
  const bad = await deliver(Buffer.from('From: sender@example.org\r\nSubject: Meeting\r\n\r\nHi'), '192.0.2.21');
  assert.equal(bad.meta.authResults, 'spf=fail dkim=none dmarc=fail');
  assert.equal(folderOf(bad.results[0].messageId), 'junk');
});

test('多收件人独立评分，标记、恢复和黑白名单不影响他人', async () => {
  const sender = 'news@outside.test';
  const deliver = () => processInbound({
    sender, rcptTo: [alice.address, bob.address], remoteIp: '192.0.2.1', helo: 'mx.outside.test',
    raw: Buffer.from('From: news@outside.test\r\nSubject: News\r\nMessage-ID: <news@outside.test>\r\n\r\nHello'),
  });
  await api(alice, 'POST', '/blacklist', { pattern: 'OUTSIDE.TEST' });
  const first = await deliver();
  const [a, b] = first.results.map(r => r.messageId);
  assert.equal(first.meta.authResults, 'spf=none dkim=none dmarc=none');
  assert.equal(folderOf(a), 'junk');
  assert.equal(folderOf(b), 'inbox');
  const report = (user, ids, action, status) => api(user, 'POST', '/messages/batch', { ids, action }, status);
  await report(bob, [a], 'not_junk', 400);
  await report(alice, [a], 'not_junk');
  assert.equal(folderOf(a), 'inbox');
  assert.equal((await api(alice, 'GET', '/antispam')).trusted[0].pattern, sender);
  await report(bob, [a, b], 'junk');
  const second = await deliver();
  assert.deepEqual(second.results.map(r => folderOf(r.messageId)), ['inbox', 'junk']);
  await api(admin, 'POST', '/admin/blacklist', { pattern: sender });
  assert.deepEqual((await deliver()).results.map(r => folderOf(r.messageId)), ['junk', 'junk']);
});

test('个人阈值与 mark_junk 过滤规则生效，普通用户无权改系统上限', async () => {
  await api(alice, 'PUT', '/antispam', { level: 'strict' });
  await api(bob, 'PUT', '/antispam', { level: 'relaxed' });
  const meta = { fromAddr: 'test@unit.test', subject: 'Filter', spamScore: 4 };
  assert.equal(folderOf(storeMessage(alice.id, meta)), 'junk');
  assert.equal(folderOf(storeMessage(bob.id, meta)), 'inbox');
  await api(bob, 'POST', '/filters', { field: 'subject', value: 'Filter', action: 'mark_junk' });
  assert.equal(folderOf(storeMessage(bob.id, meta, [], { folderType: 'inbox' })), 'junk');
  await api(bob, 'PUT', '/admin/settings', { maxMessageMB: 123 }, 403);
  await api(admin, 'PUT', '/admin/settings', { maxMessageMB: -1 }, 400);
});

async function advertisedSize(port) {
  const socket = net.connect({ host, port });
  socket.setTimeout(5000, () => socket.destroy(new Error('EHLO timeout')));
  socket.setEncoding('ascii');
  try {
    let lines = '';
    let greeted = false;
    for await (const chunk of socket) {
      lines += chunk;
      if (!greeted && lines.includes('220 ') && lines.endsWith('\r\n')) {
        greeted = true;
        socket.write('EHLO localhost\r\n');
      }
      const match = lines.match(/250[- ]SIZE (\d+)\r\n/);
      if (match) return Number(match[1]);
    }
  } finally { socket.destroy(); }
}

test('后台动态更新 EHLO SIZE 与 DATA 检查，10 MiB 附件可完整接收，配额不足返回 452', async () => {
  const MiB = 1024 * 1024;
  const send = content => client.sendMail({
    from: 'sender@outside.test', to: alice.address, subject: 'Size test', text: 'Attachment',
    attachments: [{ filename: 'test.bin', content }],
  });
  const limit = maxMessageMB => api(admin, 'PUT', '/admin/settings', { maxMessageMB });
  assert.equal(await advertisedSize(mxPort), 25 * MiB);
  await limit(1);
  for (const server of servers.slice(0, 2)) assert.equal(await advertisedSize(server.server.address().port), MiB);
  await assert.rejects(send(Buffer.alloc(MiB)), { responseCode: 552 });
  await api(admin, 'PUT', '/admin/settings', { maxMessageMB: 51201 }, 400);
  await limit(51200);
  assert.equal(await advertisedSize(mxPort), 50 * 1024 * MiB);
  const data = Buffer.alloc(10 * MiB, 93);
  const info = await send(data);
  assert.match(info.response, /^250 /);
  const row = q.get("SELECT m.id, m.size, a.path FROM messages m JOIN attachments a ON a.message_id = m.id WHERE m.subject = 'Size test'");
  assert.ok(row.size > 13 * MiB && row.size < 14 * MiB);
  assert.ok(fs.readFileSync(row.path).equals(data));
  const list = await api(alice, 'GET', '/messages');
  assert.equal('raw_eml' in list.messages[0], false);
  const { message } = await api(alice, 'GET', '/messages/' + row.id);
  assert.equal(message.attachments[0].size, data.length);
  assert.equal('raw_eml' in message, false);
  await limit(null);
  assert.equal(await advertisedSize(mxPort), 25 * MiB);
  q.run('UPDATE users SET quota_bytes = used_bytes + 10 WHERE id = ?', alice.id);
  await assert.rejects(send(Buffer.alloc(1024)), { responseCode: 452 });
  q.run('UPDATE users SET quota_bytes = 1073741824 WHERE id = ?', alice.id);
});

test('OSS 和 S3 上传、切换、转发与权限隔离（本地模拟对象存储）', async t => {
  const objects = new Map();
  const service = http.createServer(async (req, res) => {
    const key = req.url.split('?')[0];
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(key, Buffer.concat(chunks));
      res.setHeader('ETag', '"test-etag"');
    } else if (req.method === 'DELETE') {
      objects.delete(key);
      res.statusCode = 204;
    } else if (objects.has(key)) {
      res.setHeader('Content-Length', objects.get(key).length);
      return res.end(objects.get(key));
    } else res.statusCode = 404;
    res.end();
  });
  service.listen(0, host);
  await once(service, 'listening');
  t.after(() => { service.closeAllConnections(); service.close(); });
  const base = 'http://127.0.0.1:' + web.address().port;
  for (const type of ['oss', 's3']) {
    const cfg = { type, endpoint: 'http://127.0.0.1:' + service.address().port, region: 'us-east-1',
      bucket: 'openmail', prefix: 'inbox', user: 'demo', secret: 'test-secret-only' };
    await api(bob, 'PUT', '/admin/storage', cfg, 403);
    await api(admin, 'POST', '/admin/storage/test', cfg);
    const stored = await api(admin, 'PUT', '/admin/storage', cfg);
    assert.equal(stored.hasSecret, true);
    assert.ok(!JSON.stringify(stored).includes(cfg.secret));
    await api(admin, 'PUT', '/admin/storage', { ...cfg, endpoint: 'http://127.0.0.1:1', secret: '' }, 400);
    const { draftId } = await api(bob, 'POST', '/drafts', { subject: type });
    const payload = Buffer.from('attachment-' + type);
    const upload = await fetch(base + '/api/attachments?filename=file.txt&draftId=' + draftId, {
      method: 'POST', headers: { Authorization: 'Bearer ' + bob.token, 'Content-Type': 'application/octet-stream' }, body: payload,
    });
    assert.equal(upload.status, 200);
    const { id } = await upload.json();
    assert.match(q.get('SELECT path FROM attachments WHERE id=?', id).path, /^storage:/);
    await api(admin, 'PUT', '/admin/storage', { type: 'local' });
    await api(alice, 'GET', '/attachments/' + id + '/download', undefined, 404);
    const download = await fetch(base + '/api/attachments/' + id + '/download', { headers: { Authorization: 'Bearer ' + bob.token } });
    assert.ok(Buffer.from(await download.arrayBuffer()).equals(payload));
    const result = await api(bob, 'POST', '/send', { to: admin.address, draftId, subject: type, text: 'File' });
    assert.equal(result.status, 'sent');
    const mail = q.get('SELECT id, raw_eml FROM messages WHERE user_id=? AND subject=?', admin.id, type);
    assert.ok(mail.raw_eml.includes(payload.toString('base64')));
    deleteForever(bob.id, [result.sentId]);
    q.run('UPDATE attachment_cleanup SET due=0');
    await cleanAttachments();
    assert.equal(objects.size, 1);
    deleteForever(admin.id, [mail.id]);
    q.run('UPDATE attachment_cleanup SET due=0');
    await cleanAttachments();
    assert.equal(objects.size, 0);
  }
});

test('新用户使用管理员默认配额，已有账号不受影响，草稿附件累计占用空间', async () => {
  const old = q.get('SELECT quota_bytes FROM users WHERE id=?', bob.id).quota_bytes;
  await api(admin, 'PUT', '/admin/settings', { defaultQuotaMB: 51200, maxAttachmentMB: 51200 });
  await api(admin, 'PUT', '/admin/settings', { defaultQuotaMB: 0 }, 400);
  await api(admin, 'PUT', '/admin/settings', { maxAttachmentMB: 51201 }, 400);
  q.run('INSERT OR IGNORE INTO domains(name, created_at) VALUES(?, ?)', 'unit.test', Date.now());
  const { id } = await api(admin, 'POST', '/admin/users', { address: 'test@unit.test' });
  assert.equal(q.get('SELECT quota_bytes FROM users WHERE id=?', id).quota_bytes, 50 * 1024 ** 3);
  assert.equal(q.get('SELECT quota_bytes FROM users WHERE id=?', bob.id).quota_bytes, old);
  q.run('UPDATE users SET quota_bytes = used_bytes + 10 WHERE id=?', bob.id);
  const { draftId } = await api(bob, 'POST', '/drafts', {});
  const body = { draftId, filename: 'quota.txt', data: Buffer.from('123456').toString('base64') };
  await api(bob, 'POST', '/attachments', body);
  await api(bob, 'POST', '/attachments', body, 413);
  await api(bob, 'DELETE', '/drafts/' + draftId);
  q.run('UPDATE users SET quota_bytes = ? WHERE id=?', old, bob.id);
});

test('IMAP UID 有空洞时复制保留附件，CLOSE 释放正确的配额', async () => {
  const { ImapSession } = await import('../server/imap.js');
  const src = getOrCreateCustomFolder(bob.id, 'Original');
  const dest = getOrCreateCustomFolder(bob.id, 'Copies');
  q.run('UPDATE folders SET uid_next=42 WHERE id=?', src.id);
  const id = storeMessage(bob.id, { subject: 'Copy', size: 123 }, [
    { filename: 'part.txt', contentType: 'text/plain', path: 'placeholder', size: 3 },
  ], { folderId: src.id });
  const usage = () => q.get('SELECT used_bytes FROM users WHERE id=?', bob.id).used_bytes;
  const before = usage();
  const lines = [];
  const session = new ImapSession({ write: line => lines.push(line) });
  session.user = bob;
  const run = async command => {
    session.onData(Buffer.from('t ' + command + '\r\n'));
    await session.commands;
    assert.match(lines.at(-1), /^t OK/);
  };
  await run('SELECT Original');
  await run('UID COPY 42 Copies');
  assert.equal(usage(), before + 123);
  await run('UID STORE 42 +FLAGS (\\Deleted)');
  await run('CLOSE');
  assert.equal(usage(), before);
  assert.equal(q.get('SELECT id FROM messages WHERE id=?', id), undefined);
  assert.equal(q.get('SELECT a.path FROM attachments a JOIN messages m ON a.message_id=m.id WHERE m.folder_id=?', dest.id).path, 'placeholder');
});

test('仅管理员可发起更新，临时 Git 仓库保留本机数据并拦截源码冲突', async () => {
  const { checkSource, installSource, command } = await import('../server/update.js');
  await api(bob, 'GET', '/admin/update', undefined, 403);
  await api(bob, 'POST', '/admin/update', { revision: 'fake' }, 403);
  const upstream = path.join(dir, 'origin');
  const root = path.join(dir, 'working-copy');
  const git = (...args) => command(upstream, 'git', args);
  fs.mkdirSync(upstream);
  await git('init', '-b', 'main');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  const commit = async (file, value) => {
    fs.writeFileSync(path.join(upstream, file), value);
    await git('add', file);
    await git('commit', '-m', value);
  };
  fs.mkdirSync(path.join(upstream, 'data'));
  await commit('data/sample', 'seed');
  await commit('app.js', 'v1');
  await git('clone', upstream, root);
  fs.writeFileSync(path.join(root, 'data/sample'), 'local mail');
  const before = await checkSource(root);
  assert.equal(before.available, false);
  await commit('app.js', 'v2');
  const info = await checkSource(root);
  assert.equal(info.available, true);
  let backup;
  await installSource(root, info.latest, { backup: hash => { backup = hash; } });
  assert.equal(backup, before.current);
  assert.equal(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), 'v2');
  assert.equal(fs.readFileSync(path.join(root, 'data/sample'), 'utf8'), 'local mail');
  await commit('package.json', JSON.stringify({ name: 'test-app', version: '1.0.0', scripts: { postinstall: 'exit 1' } }));
  await commit('package-lock.json', JSON.stringify({ name: 'test-app', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'test-app', version: '1.0.0' } } }));
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'old'), 'old package');
  await installSource(root, (await checkSource(root)).latest);
  assert.ok(fs.existsSync(path.join(root, 'node_modules')));
  assert.ok(!fs.existsSync(path.join(root, 'node_modules', 'old')));
  assert.equal(fs.readFileSync(path.join(root, 'data/sample'), 'utf8'), 'local mail');
  await commit('data/sample', 'remote data');
  await assert.rejects(installSource(root, (await checkSource(root)).latest), /运行目录/);
  fs.writeFileSync(path.join(root, 'app.js'), 'user change');
  const dirtyInfo = await checkSource(root);
  assert.equal(dirtyInfo.dirty, true);
  assert.deepEqual(dirtyInfo.dirtyFiles, ['app.js']);
  await assert.rejects(installSource(root, dirtyInfo.latest), /未提交.*app\.js/);
});

test('更新自动兼容旧快照分叉与 lockfile 漂移，绝不丢失运行数据且拒绝真实源码分叉', async () => {
  const { checkSource, installSource, command } = await import('../server/update.js');
  const upstream = path.join(dir, 'origin-legacy');
  const root = path.join(dir, 'working-legacy');
  const ugit = (...args) => command(upstream, 'git', args);
  const wgit = (...args) => command(root, 'git', args);
  fs.mkdirSync(upstream);
  await ugit('init', '-b', 'main');
  await ugit('config', 'user.email', 'test@example.invalid');
  await ugit('config', 'user.name', 'Test');
  const ucommit = async (files, msg) => {
    for (const [f, v] of Object.entries(files)) {
      const full = path.join(upstream, f);
      if (v === null) {
        fs.rmSync(full, { force: true });
        await ugit('rm', f);
      } else {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, v);
        await ugit('add', '-f', f);
      }
    }
    await ugit('commit', '-m', msg);
  };
  const pkg = JSON.stringify({ name: 'test-legacy', version: '1.0.0' });
  const lock1 = JSON.stringify({ name: 'test-legacy', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'test-legacy', version: '1.0.0' } } });
  const lock2 = JSON.stringify({ name: 'test-legacy', version: '1.1.0', lockfileVersion: 3, packages: { '': { name: 'test-legacy', version: '1.1.0' } } });
  await ucommit({
    '.gitignore': 'data/\nfiles/\n.env\nnode_modules/\npublic/locales/*.json\n!public/locales/en.json\n!public/locales/zh.json\n',
    'data/sample': 'seed-db',
    'public/locales/en.json': '{"hi":"hi"}',
    'app.js': 'v1',
    'obsolete.js': 'old',
    'package.json': pkg,
    'package-lock.json': lock1,
  }, 'initial');

  await ugit('clone', upstream, root);
  await wgit('config', 'user.email', 'srv@example.invalid');
  await wgit('config', 'user.name', 'Server');

  // 模拟旧版 update.sh：本地运行数据、.env、语言包与 drifted package-lock.json 被提交进分支并产生合并提交
  fs.writeFileSync(path.join(root, '.env'), 'OM_SECRET=keep-me\n');
  fs.writeFileSync(path.join(root, 'data/sample'), 'live-prod-db');
  fs.mkdirSync(path.join(root, 'files/1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'files/1/att.txt'), 'user-attachment');
  fs.writeFileSync(path.join(root, 'public/locales/fr.json'), '{"hi":"bonjour"}');
  fs.writeFileSync(path.join(root, 'package-lock.json'), lock1 + '\n');
  await wgit('add', '-f', '.env', 'data/sample', 'files/1/att.txt', 'public/locales/fr.json', 'package-lock.json');
  await wgit('commit', '-m', 'runtime data snapshot 2026-08-29 14:35:00');

  // 上游推进到 v1.1.0（含新文件、修改与删除）
  await ucommit({ 'app.js': 'v2', 'package-lock.json': lock2 }, 'release v1.1.0');
  // 模拟旧版 update.sh 执行 git pull --no-rebase -X ours 留下的合并提交，随后 npm install 再次改写 package-lock.json
  await wgit('pull', '--no-rebase', '--no-edit', '-X', 'ours', 'origin', 'main');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"drifted":true}\n');
  fs.writeFileSync(path.join(root, 'public/locales/fr.json'), '{"hi":"salut"}');

  // 上游再发布一次更新（改 app.js、增 added.js、删 obsolete.js）
  await ucommit({ 'app.js': 'v3', 'added.js': 'new-file', 'obsolete.js': null }, 'release v1.1.1');

  const checked = await checkSource(root);
  assert.equal(checked.available, true);
  assert.equal(checked.dirty, false);
  assert.equal(checked.lockfileDrifted, true);

  // 服务器运行期产生的未追踪目录（如 .npm/、旧注释目录）不应触发误报 dirty
  fs.mkdirSync(path.join(root, '.npm'), { recursive: true });
  fs.writeFileSync(path.join(root, '.npm/cache.json'), '{}');
  fs.mkdirSync(path.join(root, 'data # SQLite 数据目录'), { recursive: true });
  assert.equal((await checkSource(root)).dirty, false);

  // 编辑内置 en.json 仍会被拦截，恢复后放行
  fs.writeFileSync(path.join(root, 'public/locales/en.json'), '{"hi":"edited"}');
  assert.equal((await checkSource(root)).dirty, true);
  await wgit('checkout', '--', 'public/locales/en.json');

  // 执行更新：应自动对齐旧分叉，保留所有运行数据并更新源码
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules/stale'), 'old');
  await installSource(root, checked.latest);
  assert.equal(await wgit('rev-parse', 'HEAD'), checked.latest);
  assert.equal(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), 'v3');
  assert.equal(fs.readFileSync(path.join(root, 'added.js'), 'utf8'), 'new-file');
  assert.ok(!fs.existsSync(path.join(root, 'obsolete.js')));
  assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'OM_SECRET=keep-me\n');
  assert.equal(fs.readFileSync(path.join(root, 'data/sample'), 'utf8'), 'live-prod-db');
  assert.equal(fs.readFileSync(path.join(root, 'files/1/att.txt'), 'utf8'), 'user-attachment');
  assert.equal(fs.readFileSync(path.join(root, 'public/locales/fr.json'), 'utf8'), '{"hi":"salut"}');
  assert.ok(!fs.existsSync(path.join(root, 'node_modules/stale')));
  assert.equal(await wgit('config', '--get', 'pull.ff'), 'only');
  assert.equal(await wgit('config', '--get', 'core.filemode'), 'false');
  const after = await checkSource(root);
  assert.equal(after.available, false);
  assert.equal(after.dirty, false);

  // 真实的用户自定义本地提交必须继续拦截，不能静默覆盖
  fs.writeFileSync(path.join(root, 'app.js'), 'custom-fork');
  await wgit('add', 'app.js');
  await wgit('commit', '-m', 'feat: my local fork');
  await ucommit({ 'app.js': 'v4' }, 'release v1.1.2');
  await assert.rejects(installSource(root, (await checkSource(root)).latest), /分叉/);
});

test('Docker 更新核对镜像摘要，拉取结果变更时停止重建（模拟命令）', async () => {
  const { dockerUpdater } = await import('../scripts/docker-update.mjs');
  const old = '1'.repeat(64), latest = '2'.repeat(64);
  let running = old, pulled = old, changed = true;
  const image = 'test/openmail:latest';
  const updater = await dockerUpdater(async (...args) => {
    const cmd = args.slice(0, 2).join(' ');
    if (cmd === 'compose config') return image;
    if (cmd === 'buildx imagetools') return 'Digest: sha256:' + latest;
    if (cmd === 'compose ps') return 'container';
    if (cmd === 'inspect --format') return 'sha256:' + running;
    if (cmd === 'image inspect') return JSON.stringify(['test/openmail@sha256:' + (args.at(-1) === image ? pulled : running)]);
    if (cmd === 'compose pull') { pulled = changed ? '3'.repeat(64) : latest; return ''; }
    if (cmd === 'compose up') { running = pulled; return ''; }
    throw new Error('Unexpected command');
  });
  assert.deepEqual(await updater.inspect(), { current: old, latest, available: true });
  await assert.rejects(updater.apply(old), /Stale/);
  await assert.rejects(updater.apply(latest), /changed/);
  assert.equal(running, old);
  changed = false;
  await updater.apply(latest);
  assert.equal((await updater.inspect()).available, false);
});

test('定时邮件保留正文和密送，队列内容不泄露密送人', async () => {
  const { scheduledDue } = await import('../server/mail/mailstore.js');
  const msg = { subject: 'scheduled', to: alice.address, bcc: 'private@example.invalid',
    html: '<p>hello</p>', text: 'hello', scheduledAt: Date.now() - 1 };
  const { draftId } = await api(bob, 'POST', '/send', msg);
  const scheduled = scheduledDue().find(row => row.id === draftId);
  assert.equal(scheduled.body_html, msg.html);
  assert.equal(scheduled.body_text, msg.text);
  assert.equal(scheduled.bcc_addrs, msg.bcc);
  const { sentId } = await api(bob, 'POST', '/send', { ...msg, draftId, scheduledAt: null });
  const queued = q.get('SELECT * FROM outbound_queue WHERE message_id=?', sentId);
  assert.equal(queued.recipient, msg.bcc);
  assert.ok(!queued.raw_eml.includes(msg.bcc));
  assert.equal(q.get('SELECT bcc_addrs FROM messages WHERE id=?', sentId).bcc_addrs, msg.bcc);
});

test('FTP 测试上传、读回和清理（回环接口上的被动模式）', async t => {
  const objects = new Map();
  const ftp = net.createServer(socket => {
    socket.on('error', err => { if (err.code !== 'ECONNRESET') throw err; });
    socket.setEncoding('utf8');
    const reply = line => socket.write(line + '\r\n');
    reply('220 test');
    let pending = '', data, listener;
    socket.on('close', () => { listener?.close(); data?.destroy(); });
    socket.on('data', chunk => {
      pending += chunk;
      let i;
      while ((i = pending.indexOf('\r\n')) >= 0) {
        const [verb, key] = pending.slice(0, i).split(' ');
        pending = pending.slice(i + 2);
        if (verb === 'USER') reply('331 password');
        else if (verb === 'PASS') reply('230 ok');
        else if (verb === 'FEAT') reply('211 no features');
        else if (verb === 'EPSV') {
          listener = net.createServer(conn => { data = conn; conn.on('error', () => {}); listener.close(); });
          listener.listen(0, host, () => reply('229 Entering Extended Passive Mode (|||' + listener.address().port + '|)'));
        } else if (verb === 'STOR') {
          reply('150 sending');
          const chunks = [];
          data.on('data', b => chunks.push(b));
          data.on('end', () => { objects.set(key, Buffer.concat(chunks)); reply('226 done'); });
        } else if (verb === 'RETR') {
          reply('150 sending');
          data.end(objects.get(key), () => reply('226 done'));
        } else if (verb === 'DELE') { objects.delete(key); reply('250 deleted'); }
        else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else reply('200 ok');
      }
    });
  });
  ftp.listen(0, host);
  await once(ftp, 'listening');
  t.after(() => ftp.close());
  const cfg = { type: 'ftp', endpoint: host, port: ftp.address().port, user: 'test', secret: 'mock-ftp' };
  await api(admin, 'POST', '/admin/storage/test', cfg);
  assert.equal(objects.size, 0);
  await api(admin, 'PUT', '/admin/storage', cfg);
  const { id } = await api(bob, 'POST', '/attachments', { filename: 'note.txt', data: Buffer.from('ftp').toString('base64') });
  assert.equal(objects.size, 1);
  await api(admin, 'PUT', '/admin/storage', { type: 'local' });
  const result = await fetch('http://127.0.0.1:' + web.address().port + '/api/attachments/' + id + '/download', { headers: { Authorization: 'Bearer ' + bob.token } });
  assert.equal(await result.text(), 'ftp');
});

test('v1.2.0 客户端服务开关、授权码生成与校验、CardDAV 与 Exchange 自动发现', async () => {
  const { verifyProtocolAuth } = await import('../server/util/protocol-auth.js');
  const bcrypt = (await import('bcryptjs')).default;
  q.run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync('MainPass123!', 4), alice.id);

  // 1) 读取默认配置
  const cfg = await api(alice, 'GET', '/services/config');
  assert.equal(cfg.username, alice.address);
  assert.equal(cfg.prefs.imapEnabled, true);
  assert.equal(cfg.prefs.carddavEnabled, true);
  assert.ok(cfg.endpoints.carddav.url.endsWith('/carddav/'));
  assert.ok(cfg.endpoints.exchange.autodiscoverUrl.endsWith('/autodiscover/autodiscover.xml'));

  // 2) 生成仅允许 IMAP + CardDAV 的客户端授权码
  const created = await api(alice, 'POST', '/services/keys', { label: 'iPhone', scopes: ['imap', 'carddav'] }, 201);
  assert.match(created.key, /^[2-9a-z]{4}-[2-9a-z]{4}-[2-9a-z]{4}-[2-9a-z]{4}$/);

  // 3) 开启「仅允许客户端使用授权码登录」+ 关闭 POP3
  await api(alice, 'PUT', '/services/config', { pop3Enabled: false, requireAppPassword: true });
  assert.equal((await verifyProtocolAuth(alice.address, 'MainPass123!', 'imap')).ok, false);
  assert.equal((await verifyProtocolAuth(alice.address, created.key, 'pop3')).ok, false);
  assert.equal((await verifyProtocolAuth(alice.address, created.key, 'smtp')).ok, false); // 超出 scope
  const okImap = await verifyProtocolAuth(alice.address, created.key.replace(/-/g, ''), 'imap');
  assert.equal(okImap.ok, true);
  assert.equal(okImap.via, 'app_password');

  // 4) CardDAV 完整 CRUD + PROPFIND + REPORT
  const baseUrl = 'http://127.0.0.1:' + web.address().port;
  const authHeader = 'Basic ' + Buffer.from(`${alice.address}:${created.key}`).toString('base64');
  const prop = await fetch(`${baseUrl}/carddav/`, { method: 'PROPFIND', headers: { Authorization: authHeader } });
  assert.equal(prop.status, 207);
  assert.match(await prop.text(), /current-user-principal/);

  const vcard = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Charlie Zhang\r\nEMAIL:charlie@example.org\r\nTEL:13800001111\r\nEND:VCARD\r\n';
  const abUrl = `${baseUrl}/carddav/users/${encodeURIComponent(alice.address)}/contacts/`;
  const putRes = await fetch(`${abUrl}new-1.vcf`, { method: 'PUT', headers: { Authorization: authHeader, 'Content-Type': 'text/vcard' }, body: vcard });
  assert.equal(putRes.status, 201);

  const reportRes = await fetch(abUrl, { method: 'REPORT', headers: { Authorization: authHeader, 'Content-Type': 'application/xml' }, body: '<card:addressbook-query xmlns:card="urn:ietf:params:xml:ns:carddav"/>' });
  assert.equal(reportRes.status, 207);
  assert.match(await reportRes.text(), /charlie@example\.org/);

  // 跨账号访问 CardDAV 必须返回 403
  const crossRes = await fetch(`${baseUrl}/carddav/users/${encodeURIComponent(bob.address)}/contacts/`, { method: 'PROPFIND', headers: { Authorization: authHeader } });
  assert.equal(crossRes.status, 403);

  // 5) Exchange Autodiscover（需 exchange scope）+ Mozilla Autoconfig
  const exKey = await api(alice, 'POST', '/services/keys', { label: 'Outlook', scopes: ['exchange'] }, 201);
  const exAuth = 'Basic ' + Buffer.from(`${alice.address}:${exKey.key}`).toString('base64');
  const adRes = await fetch(`${baseUrl}/autodiscover/autodiscover.xml`, { method: 'POST', headers: { Authorization: exAuth, 'Content-Type': 'text/xml' }, body: '<Autodiscover/>' });
  assert.equal(adRes.status, 200);
  const adXml = await adRes.text();
  assert.match(adXml, /<Type>IMAP<\/Type>/);
  assert.match(adXml, /<Type>SMTP<\/Type>/);

  const acRes = await fetch(`${baseUrl}/.well-known/autoconfig/mail/config-v1.1.xml`);
  assert.equal(acRes.status, 200);
  assert.match(await acRes.text(), /<clientConfig/);

  // 6) 撤销授权码后立即失效
  await api(alice, 'DELETE', `/services/keys/${created.id}`);
  assert.equal((await verifyProtocolAuth(alice.address, created.key, 'imap')).ok, false);
  await api(alice, 'PUT', '/services/config', { pop3Enabled: true, requireAppPassword: false });
});

test('v1.2.0 读信更多操作：置顶排序、往来邮件、原文与 EML 导出、拒收与举报', async () => {
  const m1 = storeMessage(alice.id, {
    fromName: 'QYYCDN', fromAddr: 'notify@qyycdn.test', toAddrs: alice.address,
    subject: 'First Notice', bodyText: 'Hello 1', rawEml: 'From: notify@qyycdn.test\r\nSubject: First Notice\r\n\r\nHello 1',
    date: Date.now() - 60_000, size: 80,
  }, [], { skipFilters: true });
  const m2 = storeMessage(alice.id, {
    fromName: 'Other', fromAddr: 'other@example.test', toAddrs: alice.address,
    subject: 'Newer Mail', bodyText: 'Hello 2', date: Date.now(), size: 80,
  }, [], { skipFilters: true });

  // 置顶旧邮件 m1，应排在 m2 之前
  await api(alice, 'POST', `/messages/${m1}/flags`, { is_pinned: true });
  const list = await api(alice, 'GET', '/messages');
  assert.equal(list.messages[0].id, m1);
  assert.equal(list.messages[0].is_pinned, 1);

  // 往来邮件筛选
  const corr = await api(alice, 'GET', `/messages?correspondent=${encodeURIComponent('notify@qyycdn.test')}`);
  assert.ok(corr.messages.some(x => x.id === m1));
  assert.ok(!corr.messages.some(x => x.id === m2));

  // 查看原文 & 导出 EML
  const raw = await api(alice, 'GET', `/messages/${m1}/raw`);
  assert.match(raw.raw, /Subject: First Notice/);
  const emlRes = await fetch(`http://127.0.0.1:${web.address().port}/api/messages/${m1}/eml`, { headers: { Authorization: 'Bearer ' + alice.token } });
  assert.equal(emlRes.status, 200);
  assert.match(emlRes.headers.get('content-type'), /message\/rfc822/);
  assert.match(await emlRes.text(), /Hello 1/);

  // 拒收发件人：加入黑名单并移入垃圾邮件
  const blk = await api(alice, 'POST', `/messages/${m1}/block`);
  assert.equal(blk.blocked, 'notify@qyycdn.test');
  assert.equal(folderOf(m1), 'junk');

  // 举报邮件：移入垃圾邮件并写审计日志
  await api(alice, 'POST', `/messages/${m2}/report`);
  assert.equal(folderOf(m2), 'junk');
  assert.ok(q.get("SELECT id FROM audit_logs WHERE action = 'mail.report_abuse' AND detail LIKE ?", `%msg#${m2}%`));
});

test('v1.2.0 管理员附件存储：过期策略、自动清理、全站附件列表/预览/删除', async () => {
  // 上传 2 个附件：1 个设为 10 天前（过期），1 个设为今天（未过期）
  const aOld = await api(alice, 'POST', '/attachments', { filename: 'old-report.txt', contentType: 'text/plain', data: Buffer.from('expired-body').toString('base64') });
  const aNew = await api(bob, 'POST', '/attachments', { filename: 'fresh-note.txt', contentType: 'text/plain', data: Buffer.from('fresh-body').toString('base64') });
  const oldRow = q.get('SELECT * FROM attachments WHERE id = ?', aOld.id);
  const newRow = q.get('SELECT * FROM attachments WHERE id = ?', aNew.id);
  q.run('UPDATE attachments SET created_at = ? WHERE id = ?', Date.now() - 10 * 86400_000, aOld.id);

  // 非管理员无权访问
  await api(bob, 'GET', '/admin/attachments', undefined, 403);

  // 设置 7 天过期策略，校验统计与列表
  const ret = await api(admin, 'PUT', '/admin/storage/retention', { retentionDays: 7 });
  assert.equal(ret.retentionDays, 7);
  assert.ok(ret.stats.expiredCount >= 1);

  const list = await api(admin, 'GET', '/admin/attachments?q=old-report');
  assert.equal(list.attachments.length, 1);
  assert.equal(list.attachments[0].id, aOld.id);
  assert.equal(list.attachments[0].is_expired, true);

  // 管理员预览附件
  const pv = await fetch(`http://127.0.0.1:${web.address().port}/api/admin/attachments/${aOld.id}/preview`, { headers: { Authorization: 'Bearer ' + admin.token } });
  assert.equal(pv.status, 200);
  assert.equal(await pv.text(), 'expired-body');

  // 立即清理过期附件：oldRow 物理文件被删除，newRow 完好保留
  const purged = await api(admin, 'POST', '/admin/storage/purge-expired');
  assert.ok(purged.purged >= 1);
  assert.equal(q.get('SELECT id FROM attachments WHERE id = ?', aOld.id), undefined);
  assert.ok(!fs.existsSync(oldRow.path));
  assert.ok(fs.existsSync(newRow.path));

  // 管理员手动删除单个附件：物理文件立即删除
  const delRes = await api(admin, 'DELETE', `/admin/attachments/${aNew.id}`);
  assert.equal(delRes.deleted, 1);
  assert.ok(!fs.existsSync(newRow.path));

  // 恢复为永久保存（0）
  const perm = await api(admin, 'PUT', '/admin/storage/retention', { retentionDays: 0 });
  assert.equal(perm.retentionDays, 0);
  assert.equal(perm.stats.expiredCount, 0);
});
