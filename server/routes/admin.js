// 管理端路由：仪表盘统计 / 用户 / 域名(DKIM) / 别名 / 黑名单 / 审计 / SMTP测试 / 备份
import { Router } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import dns from 'node:dns';
import net from 'node:net';
import bcrypt from 'bcryptjs';
import { db, q, now, audit, getSetting, setSetting } from '../db.js';
import { config, ensureDirs } from '../config.js';
import { requireAuth, revokeUserSessions } from '../util/auth.js';
import { generateDkimKeys, randomToken } from '../util/crypto.js';
import {
  currentStorage, storageConfig, saveStorage, testStorage, attachmentStream,
  attachmentRetentionDays, setAttachmentRetentionDays, attachmentStats,
  listAllAttachments, deleteAttachmentsByIds, purgeExpiredAttachments,
} from '../mail/storage.js';
import { checkUpdates, requestUpdate } from '../update.js';
import { smtpMaxBytes, MiB, defaultQuotaMB, validQuota } from '../mail/limits.js';
import { sendMessage } from '../mail/outbound.js';
import { ensureSystemFolders } from '../mail/mailstore.js';
import {
  saveGlobalAiConfig, globalAiAdminResponse, ensureGlobalReady, callGlobalOpenAI,
  fetchModelsWithConfig, resolveEndpoint, failAi, TEST_TIMEOUT_MS,
} from '../mail/ai-service.js';
import { evaluateAiSpam, getAiAntispamStats } from '../mail/ai-antispam.js';

const router = Router();
// 所有 /admin 路由要求管理员角色（RBAC）
const guard = (req, res, next) => requireAuth('admin')(req, res, next);
router.use('/admin', guard);

// ---------- DNS 解析连通性一键检测 ----------
router.get('/admin/domains/:id/check', async (req, res) => {
  const d = q.get('SELECT * FROM domains WHERE id = ?', req.params.id);
  if (!d) return res.status(404).json({ error: '域名不存在' });
  const base = config.baseUrl.replace(/^https?:\/\//, '').split(':')[0] || `mail.${d.name}`;
  const ip = String(req.query.ip || '').trim();
  const dnsProm = dns.promises;
  const results = [];

  const check = async (name, expectSub, note, run) => {
    try {
      const found = (await run()) || null;
      const ok = !!found && (expectSub === '' || String(found).toLowerCase().includes(expectSub.toLowerCase()));
      results.push({ name, expected: expectSub || '—', found, ok, note: note || '' });
    } catch (e) {
      results.push({ name, expected: expectSub || '—', found: null, ok: false, note: (note || '') + (e.code ? ` (${e.code})` : '') });
    }
  };

  await check(`A 记录 · ${base}`, '', '邮件服务器主机名指向服务器 IP',
    async () => (await dnsProm.resolve4(base)).join(', '));
  await check(`MX 记录 · ${d.name}`, base, '告诉外部服务器把信投到哪里',
    async () => (await dnsProm.resolveMx(d.name)).sort((a, b) => a.priority - b.priority).map(m => m.exchange).join(', '));
  await check('SPF · TXT', 'v=spf1', '声明有权代本域发信的 IP',
    async () => {
      const flat = (await dnsProm.resolveTxt(d.name)).map(t => t.join(''));
      return flat.find(s => s.startsWith('v=spf1')) || null;
    });
  await check(`DKIM · ${d.dkim_selector}._domainkey`, 'v=DKIM1', '发信签名公钥',
    async () => {
      const flat = (await dnsProm.resolveTxt(`${d.dkim_selector}._domainkey.${d.name}`)).map(t => t.join(''));
      return flat.find(s => s.replace(/\s/g, '').startsWith('v=DKIM1')) || null;
    });
  await check('DMARC · _dmarc', 'v=DMARC', '验证失败策略与报告',
    async () => {
      const flat = (await dnsProm.resolveTxt(`_dmarc.${d.name}`)).map(t => t.join(''));
      return flat.find(s => s.startsWith('v=DMARC')) || null;
    });
  if (ip) {
    let ptr = null;
    try { ptr = (await dnsProm.reverse(ip))[0] || null; } catch {}
    results.push({ name: `PTR 反向解析 · ${ip}`, expected: base, found: ptr, ok: !!ptr && ptr.toLowerCase().includes(base.toLowerCase()),
      note: 'PTR 不在 DNS 服务商配置，需在云服务商控制台/工单设置' });
  }
  // 本机 SMTP 收信端口连通（验证服务在监听；外部能否连入取决于安全组/防火墙）
  const banner = await new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: config.smtpPort }, () => {});
    let got = null;
    const done = (v) => { try { sock.destroy(); } catch {} resolve(v); };
    sock.setTimeout(3000, () => done(null));
    sock.on('data', (buf) => { if (/^220/.test(buf.toString())) { got = `220 就绪（本机 :${config.smtpPort}）`; done(got); } });
    sock.on('error', () => done(null));
  });
  results.push({ name: `SMTP 收信监听 · 本机:${config.smtpPort}`, expected: '220', found: banner, ok: !!banner,
    note: '本机自测。外部能否连入还取决于云安全组/防火墙对入站 25 端口的放行' });

  res.json({ domain: d.name, ok: results.every(r => r.ok), results });
});

// ---------- 仪表盘 ----------
// 探测服务器公网出口 IP（用于 DNS 记录示例预填；NAT 场景可能不准，允许手动修改）
router.get('/admin/myip', async (req, res) => {
  const services = ['https://api.ipify.org', 'https://ifconfig.me/ip', 'https://ipecho.net/plain'];
  for (const s of services) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const r = await fetch(s, { signal: controller.signal });
      clearTimeout(timer);
      const ip = (await r.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return res.json({ ip });
    } catch {}
  }
  res.json({ ip: '' });
});

router.get('/admin/stats', (req, res) => {
  const users = q.get('SELECT COUNT(*) AS c FROM users').c;
  const domains = q.get('SELECT COUNT(*) AS c FROM domains').c;
  const messages = q.get('SELECT COUNT(*) AS c FROM messages').c;
  const storage = q.get('SELECT COALESCE(SUM(used_bytes),0) AS s FROM users').s;
  const sentToday = q.get('SELECT COUNT(*) AS c FROM messages WHERE delivered_at > ? AND auth_results = ?', startOfDay(), 'outgoing').c;
  const receivedToday = q.get('SELECT COUNT(*) AS c FROM messages WHERE delivered_at > ? AND auth_results != ?', startOfDay(), 'outgoing').c;
  const spam = q.get("SELECT COUNT(*) AS c FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.type = 'junk'").c;
  // 近 14 天收发曲线
  const chart = [];
  for (let i = 13; i >= 0; i--) {
    const dayStart = startOfDay(-i);
    const dayEnd = startOfDay(-i + 1);
    const sent = q.get('SELECT COUNT(*) AS c FROM messages WHERE delivered_at >= ? AND delivered_at < ? AND auth_results = ?', dayStart, dayEnd, 'outgoing').c;
    const recv = q.get('SELECT COUNT(*) AS c FROM messages WHERE delivered_at >= ? AND delivered_at < ? AND auth_results != ?', dayStart, dayEnd, 'outgoing').c;
    chart.push({ date: new Date(dayStart).toISOString().slice(0, 10), sent, received: recv });
  }
  const queue = q.get("SELECT COUNT(*) AS c FROM outbound_queue WHERE status = 'queued'").c;
  const failed = q.get("SELECT COUNT(*) AS c FROM outbound_queue WHERE status = 'failed'").c;
  res.json({
    users, domains, messages, storage, sentToday, receivedToday, spam,
    chart, queue, failed,
    uptimeSec: Math.floor(process.uptime()),
    memMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    nodeVersion: process.version,
  });
});

function startOfDay(offsetDays = 0) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime() + offsetDays * 86400000;
}

// ---------- 用户管理 ----------
router.get('/admin/users', (req, res) => {
  const users = q.all(
    `SELECT u.id, u.address, u.display_name, u.role, u.status, u.quota_bytes, u.used_bytes,
       u.totp_enabled, u.created_at, u.last_login_at,
       (SELECT COUNT(*) FROM messages m WHERE m.user_id = u.id) AS message_count
     FROM users u ORDER BY u.id`
  );
  res.json({ users, defaultQuotaMB: defaultQuotaMB() });
});

router.post('/admin/users', (req, res) => {
  const b = req.body || {};
  const address = String(b.address || '').toLowerCase().trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(address)) return res.status(400).json({ error: '邮箱地址无效' });
  const domain = address.split('@')[1];
  if (!q.get('SELECT id FROM domains WHERE name = ?', domain)) return res.status(400).json({ error: `域名 ${domain} 未托管` });
  if (q.get('SELECT id FROM users WHERE address = ?', address)) return res.status(409).json({ error: '邮箱已存在' });
  const password = b.password || randomToken(9);
  const role = ['admin', 'user', 'temp'].includes(b.role) ? b.role : 'user';
  const quotaMB = Number(b.quotaMB ?? defaultQuotaMB());
  if (!validQuota(quotaMB)) return res.status(400).json({ error: '请填写有效的邮箱配额（MiB）' });
  const quota = quotaMB * MiB;
  q.run(
    'INSERT INTO users(address, display_name, password_hash, role, quota_bytes, created_at) VALUES(?,?,?,?,?,?)',
    address, b.displayName || address.split('@')[0], bcrypt.hashSync(password, config.bcryptRounds), role, quota, now()
  );
  const u = q.get('SELECT * FROM users WHERE address = ?', address);
  ensureSystemFolders(u.id);
  audit(u.id, 'admin', 'admin.user_create', `创建用户 ${address} (${role})`);
  res.json({ id: u.id, initialPassword: b.password ? undefined : password });
});

router.patch('/admin/users/:id', (req, res) => {
  const u = q.get('SELECT * FROM users WHERE id = ?', req.params.id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  const b = req.body || {};
  if (b.quotaMB !== undefined && !validQuota(Number(b.quotaMB))) return res.status(400).json({ error: '请填写有效的邮箱配额（MiB）' });
  if (b.role && ['admin', 'user', 'temp'].includes(b.role)) {
    q.run('UPDATE users SET role = ? WHERE id = ?', b.role, u.id);
  }
  if (b.status && ['active', 'banned'].includes(b.status)) {
    q.run('UPDATE users SET status = ? WHERE id = ?', b.status, u.id);
    if (b.status === 'banned') revokeUserSessions(u.id);
  }
  if (b.quotaMB) {
    q.run('UPDATE users SET quota_bytes = ? WHERE id = ?', Number(b.quotaMB) * MiB, u.id);
  }
  if (b.password) {
    if (String(b.password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });
    q.run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(b.password, config.bcryptRounds), u.id);
    revokeUserSessions(u.id);
  }
  audit(u.id, 'admin', 'admin.user_update', `更新用户 ${u.address}: ${JSON.stringify({ ...b, password: b.password ? '(已重置)' : undefined })}`);
  res.json({ ok: true });
});

router.delete('/admin/users/:id', (req, res) => {
  const u = q.get('SELECT * FROM users WHERE id = ?', req.params.id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  if (u.id === req.user.id) return res.status(400).json({ error: '不能删除自己' });
  // 级联清理
  for (const t of ['messages', 'folders', 'contacts', 'contact_groups', 'tags', 'filters', 'sessions', 'blacklist']) {
    try { q.run(`DELETE FROM ${t} WHERE user_id = ?`, u.id); } catch {}
  }
  q.run('DELETE FROM users WHERE id = ?', u.id);
  audit(null, 'admin', 'admin.user_delete', `删除用户 ${u.address}`);
  res.json({ ok: true });
});

// ---------- 域名管理 ----------
router.get('/admin/domains', (req, res) => {
  const domains = q.all('SELECT * FROM domains ORDER BY id');
  res.json({ domains: domains.map(d => ({ ...d, dkim_private_key: undefined })) });
});

router.post('/admin/domains', (req, res) => {
  const name = String(req.body?.name || '').toLowerCase().trim();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(name)) return res.status(400).json({ error: '域名格式无效' });
  if (q.get('SELECT id FROM domains WHERE name = ?', name)) return res.status(409).json({ error: '域名已存在' });
  const keys = generateDkimKeys();
  const info = q.run(
    'INSERT INTO domains(name, dkim_selector, dkim_private_key, dkim_public_key, created_at) VALUES(?,?,?,?,?)',
    name, config.dkimSelector, keys.privateKey, keys.publicKey, now()
  );
  audit(null, 'admin', 'admin.domain_add', `添加域名 ${name}（已生成 DKIM 密钥）`);
  res.json({ id: Number(info.lastInsertRowid) });
});

router.delete('/admin/domains/:id', (req, res) => {
  const d = q.get('SELECT * FROM domains WHERE id = ?', req.params.id);
  if (!d) return res.status(404).json({ error: '域名不存在' });
  const inUse = q.get("SELECT COUNT(*) AS c FROM users WHERE address LIKE ?", '%@' + d.name);
  if (inUse.c > 0) return res.status(400).json({ error: `仍有 ${inUse.c} 个用户使用该域名，请先删除或迁移` });
  q.run('DELETE FROM domains WHERE id = ?', d.id);
  audit(null, 'admin', 'admin.domain_delete', `删除域名 ${d.name}`);
  res.json({ ok: true });
});

router.patch('/admin/domains/:id', (req, res) => {
  const d = q.get('SELECT * FROM domains WHERE id = ?', req.params.id);
  if (!d) return res.status(404).json({ error: '域名不存在' });
  const b = req.body || {};
  if (b.catchAll !== undefined) {
    if (b.catchAll) {
      const u = q.get('SELECT * FROM users WHERE address = ?', String(b.catchAll).toLowerCase());
      if (!u) return res.status(400).json({ error: 'Catch-all 目标邮箱不存在' });
      q.run('UPDATE domains SET catch_all_mailbox = ? WHERE id = ?', u.address, d.id);
    } else {
      q.run('UPDATE domains SET catch_all_mailbox = NULL WHERE id = ?', d.id);
    }
  }
  if (b.regenerateDkim) {
    const keys = generateDkimKeys();
    q.run('UPDATE domains SET dkim_private_key = ?, dkim_public_key = ? WHERE id = ?', keys.privateKey, keys.publicKey, d.id);
  }
  audit(null, 'admin', 'admin.domain_update', `更新域名 ${d.name}`);
  res.json({ ok: true });
});

// DNS 配置记录展示
router.get('/admin/domains/:id/dns', (req, res) => {
  const d = q.get('SELECT * FROM domains WHERE id = ?', req.params.id);
  if (!d) return res.status(404).json({ error: '域名不存在' });
  const host = config.baseUrl.replace(/^https?:\/\//, '').split(':')[0] || `mail.${d.name}`;
  const ip = req.query.ip || '203.0.113.10';
  res.json({
    domain: d.name,
    selector: d.dkim_selector,
    records: [
      { type: 'A', name: host, value: ip, note: '邮件服务器主机名 → 服务器公网 IP' },
      { type: 'MX', name: d.name, value: `${host} (优先级 10)`, note: '告诉其他服务器往哪里投递' },
      { type: 'TXT (SPF)', name: d.name, value: `v=spf1 mx ip4:${ip} ~all`, note: '观察一周后可将 ~all 改为 -all' },
      { type: 'TXT (DKIM)', name: `${d.dkim_selector}._domainkey.${d.name}`, value: `v=DKIM1; k=rsa; p=${d.dkim_public_key}`, note: 'DKIM 公钥' },
      { type: 'TXT (DMARC)', name: `_dmarc.${d.name}`, value: `v=DMARC1; p=none; rua=mailto:admin@${d.name}`, note: '先 p=none 收报告，稳定后改 p=quarantine' },
      { type: 'PTR', name: ip, value: host, note: '在云服务商/VPS 控制台设置反向解析' },
    ],
  });
});

// ---------- 别名管理 ----------
router.get('/admin/aliases', (req, res) => {
  const aliases = q.all(
    `SELECT a.*, d.name AS domain_name FROM aliases a JOIN domains d ON d.id = a.domain_id ORDER BY a.id DESC`
  );
  res.json({ aliases });
});

router.post('/admin/aliases', (req, res) => {
  const source = String(req.body?.source || '').toLowerCase().trim();
  const destination = String(req.body?.destination || '').toLowerCase().trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(source)) return res.status(400).json({ error: '别名地址无效' });
  const dest = q.get('SELECT * FROM users WHERE address = ?', destination);
  if (!dest) return res.status(400).json({ error: '目标邮箱不存在' });
  const domain = q.get('SELECT * FROM domains WHERE name = ?', source.split('@')[1]);
  if (!domain) return res.status(400).json({ error: '别名域名未托管' });
  if (q.get('SELECT id FROM aliases WHERE source = ?', source)) return res.status(409).json({ error: '别名已存在' });
  const info = q.run('INSERT INTO aliases(domain_id, source, destination, created_at) VALUES(?,?,?,?)', domain.id, source, destination, now());
  audit(null, 'admin', 'admin.alias_add', `${source} → ${destination}`);
  res.json({ id: Number(info.lastInsertRowid) });
});

router.patch('/admin/aliases/:id', (req, res) => {
  q.run('UPDATE aliases SET enabled = ? WHERE id = ?', req.body?.enabled ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

router.delete('/admin/aliases/:id', (req, res) => {
  q.run('DELETE FROM aliases WHERE id = ?', req.params.id);
  res.json({ ok: true });
});

// ---------- 全局黑名单 ----------
router.get('/admin/blacklist', (req, res) => {
  res.json({ entries: q.all('SELECT * FROM blacklist WHERE user_id IS NULL ORDER BY id DESC') });
});

router.post('/admin/blacklist', (req, res) => {
  const pattern = String(req.body?.pattern || '').toLowerCase().trim();
  if (!pattern || /\s/.test(pattern)) return res.status(400).json({ error: '请输入有效地址或域名' });
  const info = q.run('INSERT INTO blacklist(user_id, pattern, created_at) VALUES(NULL, ?, ?)', pattern, now());
  audit(null, 'admin', 'admin.blacklist_add', pattern);
  res.json({ id: Number(info.lastInsertRowid) });
});

router.delete('/admin/blacklist/:id', (req, res) => {
  q.run('DELETE FROM blacklist WHERE id = ? AND user_id IS NULL', req.params.id);
  res.json({ ok: true });
});

// ---------- 审计日志 ----------
router.get('/admin/audit', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const pageSize = 50;
  const total = q.get('SELECT COUNT(*) AS c FROM audit_logs').c;
  const logs = q.all(
    'SELECT * FROM audit_logs ORDER BY id DESC LIMIT ? OFFSET ?', pageSize, (page - 1) * pageSize
  );
  res.json({ logs, total, page, pageSize });
});

// ---------- 日志文件 ----------
router.get('/admin/logs', (req, res) => {
  const dir = path.join(config.dataDir, 'logs');
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.log')).sort();
    if (!files.length) return res.json({ file: '', lines: ['（暂无日志文件）'] });
    const latest = files[files.length - 1];
    const content = fs.readFileSync(path.join(dir, latest), 'utf8');
    res.json({ file: latest, lines: content.split(/\r?\n/).slice(-400) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/logs/download', (req, res) => {
  const dir = path.join(config.dataDir, 'logs');
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.log')).sort();
    if (!files.length) return res.status(404).json({ error: '暂无日志文件' });
    const latest = files[files.length - 1];
    audit(null, 'admin', 'admin.logs_download', latest);
    res.download(path.join(dir, latest), latest);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/update', async (req, res) => {
  res.json(await checkUpdates(req.query.refresh === '1'));
});

router.post('/admin/update', async (req, res) => {
  if (!req.get('authorization')?.startsWith('Bearer ')) return res.status(403).json({ error: '请使用管理员会话令牌' });
  try {
    await requestUpdate(req.body?.revision, current => {
      const dir = path.join(config.dataDir, 'backups');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, 'before-' + String(current).slice(0, 12) + '-' + Date.now() + '.db');
      db.prepare('VACUUM INTO ?').run(file);
    });
    audit(req.user.id, req.user.address, 'admin.update', req.body.revision);
    res.status(202).json({ ok: true });
  } catch (e) { res.status(409).json({ error: e.code ? '无法提交更新请求' : e.message }); }
});

// ---------- 附件存储与全局附件管理 ----------
router.get('/admin/storage', (req, res) => {
  res.json({ ...currentStorage(), retentionDays: attachmentRetentionDays(), stats: attachmentStats() });
});

router.post('/admin/storage/test', async (req, res) => {
  let p;
  try { p = storageConfig(req.body); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  try {
    await testStorage(p);
    res.json({ ok: true });
  } catch {
    res.status(502).json({ error: '存储测试失败，请检查地址、凭据、证书及目录的读写和删除权限' });
  }
});

router.put('/admin/storage', (req, res) => {
  try {
    const p = storageConfig(req.body);
    saveStorage(p);
    audit(req.user.id, req.user.address, 'admin.storage', p.type);
    res.json({ ...currentStorage(), retentionDays: attachmentRetentionDays(), stats: attachmentStats() });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.put('/admin/storage/retention', (req, res) => {
  try {
    const days = setAttachmentRetentionDays(req.body?.retentionDays);
    audit(req.user.id, req.user.address, 'admin.storage_retention', days === 0 ? '永久保存' : `${days} 天后自动删除`);
    res.json({ ok: true, retentionDays: days, stats: attachmentStats() });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/admin/storage/purge-expired', async (req, res) => {
  try {
    const result = await purgeExpiredAttachments();
    audit(req.user.id, req.user.address, 'admin.storage_purge', `手动清理过期附件 ${result.purged} 个 (${result.freedBytes} B)`);
    res.json({ ok: true, ...result, stats: attachmentStats() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/admin/attachments', (req, res) => {
  const { page = '1', pageSize = '30', q: term = '', location = 'all', expired = '0' } = req.query;
  res.json(listAllAttachments({
    page: parseInt(page, 10) || 1,
    pageSize: parseInt(pageSize, 10) || 30,
    q: String(term || ''),
    location: String(location || 'all'),
    expiredOnly: expired === '1',
  }));
});

for (const mode of ['download', 'preview']) {
  router.get('/admin/attachments/:id/' + mode, async (req, res) => {
    const a = q.get('SELECT * FROM attachments WHERE id = ?', Number(req.params.id));
    if (!a) return res.status(404).json({ error: '附件不存在或已过期清理' });
    const ct = String(a.content_type || 'application/octet-stream').toLowerCase();
    const isRaster = /^image\/(png|gif|jpe?g|webp|avif)$/i.test(ct);
    const isPdf = ct === 'application/pdf';
    const isTextLike = /^(text\/|application\/(json|xml|javascript)|message\/rfc822)/i.test(ct)
      || /\.(txt|log|csv|json|xml|md|eml|ics|vcf|yml|yaml|conf|ini)$/i.test(a.filename);
    try {
      const stream = await attachmentStream(a.path);
      if (mode === 'preview' && (isRaster || isPdf || isTextLike)) {
        res.setHeader('Content-Type', isRaster || isPdf ? ct : 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
        res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
      } else {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
      }
      res.setHeader('Content-Length', a.size);
      res.setHeader('Cache-Control', 'private, no-store');
      await pipeline(stream, res);
    } catch {
      if (!res.headersSent && !res.destroyed) res.status(502).json({ error: '附件读取失败' });
    }
  });
}

router.delete('/admin/attachments/:id', async (req, res) => {
  try {
    const resDel = await deleteAttachmentsByIds([Number(req.params.id)]);
    if (!resDel.deleted) return res.status(404).json({ error: '附件不存在' });
    audit(req.user.id, req.user.address, 'admin.attachment_delete', `删除附件 #${req.params.id} (${resDel.filenames.join(', ')})`);
    res.json({ ok: true, ...resDel, stats: attachmentStats() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/admin/attachments/batch-delete', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (!ids.length) return res.status(400).json({ error: '请选择要删除的附件' });
    const resDel = await deleteAttachmentsByIds(ids);
    audit(req.user.id, req.user.address, 'admin.attachment_batch_delete', `批量删除 ${resDel.deleted} 个附件 (${resDel.freedBytes} B)`);
    res.json({ ok: true, ...resDel, stats: attachmentStats() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- 系统设置 ----------
router.get('/admin/settings', (req, res) => {
  res.json({
    siteName: getSetting('site_name', config.siteName),
    registration: getSetting('registration', String(config.registrationEnabled)) === 'true',
    maxMessageMB: smtpMaxBytes() / MiB,
    defaultQuotaMB: defaultQuotaMB(),
    smtpDefaultMB: config.smtpMaxSize / MiB,
    smtpOverride: !!getSetting('smtp_max_mb'),
    maxAttachmentMB: Math.max(1, parseInt(getSetting('max_attachment_mb', '25')) || 25),
    relay: { configured: !!config.relay.host, host: config.relay.host, port: config.relay.port },
    smtp: {
      mxPort: config.smtpPort, submissionPort: config.submissionPort,
      imapPort: config.imapPort, pop3Port: config.pop3Port,
    },
    adminCode: getSetting('admin_code', ''),
  });
});

router.put('/admin/settings', (req, res) => {
  const b = req.body || {};
  if (b.defaultQuotaMB !== undefined && !validQuota(b.defaultQuotaMB)) {
    return res.status(400).json({ error: '请填写有效的新用户邮箱配额（MiB）' });
  }
  if (b.maxAttachmentMB !== undefined && (!Number.isInteger(b.maxAttachmentMB) || b.maxAttachmentMB < 1 || b.maxAttachmentMB > 51200)) {
    return res.status(400).json({ error: '附件上限须为 1–51200 MiB 的整数' });
  }
  if (b.maxMessageMB !== undefined) {
    const mb = b.maxMessageMB;
    if (mb !== null && (!Number.isInteger(mb) || mb < 1 || mb > 51200)) {
      return res.status(400).json({ error: 'SMTP 邮件上限须为 1–51200 MiB 的整数（最多 50 GiB）' });
    }
    if (mb === null) q.run("DELETE FROM settings WHERE key = 'smtp_max_mb'");
    else setSetting('smtp_max_mb', mb);
    audit(req.user.id, req.user.address, 'admin.smtp_size', 'SIZE=' + smtpMaxBytes());
  }
  if (b.defaultQuotaMB !== undefined) setSetting('default_quota_mb', b.defaultQuotaMB);
  if (b.siteName !== undefined) setSetting('site_name', b.siteName);
  if (b.registration !== undefined) setSetting('registration', String(!!b.registration));
  if (b.adminCode !== undefined) setSetting('admin_code', b.adminCode);
  if (b.maxAttachmentMB !== undefined) {
    const mb = Math.min(51200, Math.max(1, parseInt(b.maxAttachmentMB) || 25));
    setSetting('max_attachment_mb', String(mb));
  }
  audit(null, 'admin', 'admin.settings', '更新系统设置');
  res.json({ ok: true });
});

// ---------- SMTP 测试 ----------
router.post('/admin/smtp-test', async (req, res) => {
  const { to } = req.body || {};
  try {
    const result = await sendMessage(req.user, {
      to, subject: `【${config.siteName}】SMTP 测试邮件`,
      text: `这是一封测试邮件。\n发送时间: ${new Date().toLocaleString()}\n如果你收到了它，说明发信链路工作正常。`,
      html: `<p>这是一封 <b>测试邮件</b>。</p><p>发送时间: ${new Date().toLocaleString()}</p><p>如果你收到了它，说明发信链路工作正常。</p>`,
    }, [], null);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- 外发队列 ----------
router.get('/admin/queue', (req, res) => {
  res.json({ queue: q.all('SELECT id, sender, recipient, attempts, status, last_error, next_attempt_at FROM outbound_queue ORDER BY id DESC LIMIT 100') });
});

// ---------- 备份 ----------
router.get('/admin/backup', (req, res) => {
  ensureDirs();
  const backupPath = path.join(config.dataDir, `backup-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    audit(null, 'admin', 'admin.backup', '下载数据库备份');
    res.download(backupPath, `openmail-backup-${new Date().toISOString().slice(0, 10)}.db`, (err) => {
      fs.unlink(backupPath, () => {});
    });
  } catch (err) {
    res.status(500).json({ error: '备份失败: ' + err.message });
  }
});

// ---------- 全局 AI 助手配置与 AI 智能反垃圾 ----------
router.get('/admin/ai/config', (req, res) => {
  res.json({
    config: globalAiAdminResponse(),
    stats: getAiAntispamStats(),
  });
});

router.put('/admin/ai/config', (req, res) => {
  try {
    const saved = saveGlobalAiConfig(req.body || {});
    audit(req.user.id, req.user.address, 'admin.ai_config',
      `全局 AI: ${saved.baseUrl || '(空)'} / ${saved.model || '(空)'} enabled=${saved.enabled ? 1 : 0} antispam=${saved.antispamEnabled ? 1 : 0} (${saved.antispamMode})`);
    res.json({
      ok: true,
      config: globalAiAdminResponse(saved),
      stats: getAiAntispamStats(),
    });
  } catch (err) {
    failAi(res, err);
  }
});

router.post('/admin/ai/test', async (req, res) => {
  const startedAt = Date.now();
  try {
    const c = ensureGlobalReady({ allowDisabled: true });
    const reply = await callGlobalOpenAI([
      { role: 'user', content: 'Reply with exactly: OK' },
    ], { temperature: 0, maxTokens: 256, timeoutMs: TEST_TIMEOUT_MS, allowDisabled: true });
    res.json({
      ok: true,
      reply: String(reply).trim(),
      endpoint: resolveEndpoint(c.baseUrl),
      model: c.model,
      latencyMs: Date.now() - startedAt,
    });
  } catch (err) {
    const status = err.code === 'AI_NOT_CONFIGURED' ? 400 : 502;
    res.status(status).json({ error: err.message, code: err.code || 'AI_UPSTREAM_ERROR' });
  }
});

router.get('/admin/ai/models', async (req, res) => {
  try {
    const c = ensureGlobalReady({ allowDisabled: true });
    const models = await fetchModelsWithConfig(c);
    res.json({ models });
  } catch (err) {
    failAi(res, err);
  }
});

router.post('/admin/ai/antispam-test', async (req, res) => {
  const b = req.body || {};
  const subject = String(b.subject || '').trim();
  const text = String(b.text || '').trim();
  if (!subject && !text) return res.status(400).json({ error: '请填写测试邮件的主题或正文' });
  try {
    const result = await evaluateAiSpam({
      fromName: String(b.fromName || ''),
      fromAddr: String(b.from || 'sender@example.com').trim(),
      replyTo: String(b.replyTo || ''),
      subject,
      bodyText: text,
      bodyHtml: '',
      authResults: String(b.authResults || 'spf=none dkim=none dmarc=none'),
      ruleScore: Number(b.ruleScore || 0),
      ruleReasons: String(b.ruleReasons || ''),
    }, { force: true });
    res.json({ ok: true, result });
  } catch (err) {
    failAi(res, err);
  }
});

// 邮件收发统计（供仪表盘表格）
router.get('/admin/mail-stats', (req, res) => {
  const byDay = q.all(
    `SELECT date(delivered_at/1000, 'unixepoch') AS day,
       SUM(CASE WHEN auth_results = 'outgoing' THEN 1 ELSE 0 END) AS sent,
       SUM(CASE WHEN auth_results != 'outgoing' THEN 1 ELSE 0 END) AS received,
       SUM(CASE WHEN folder_id IN (SELECT id FROM folders WHERE type='junk') THEN 1 ELSE 0 END) AS spam
     FROM messages GROUP BY day ORDER BY day DESC LIMIT 30`
  );
  res.json({ byDay });
});

export default router;
