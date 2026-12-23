// 邮件相关路由：文件夹 / 列表 / 详情 / 草稿 / 发送 / 批量操作 / 附件 / 搜索
import { Router } from 'express';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { persistAttachment, attachmentStream } from '../mail/storage.js';
import fs from 'node:fs';
import { q, now, audit, getSetting } from '../db.js';
import { requireAuth, logAudit } from '../util/auth.js';
import {
  listMessages, searchAllFolders, searchCorrespondence, getMessageFull, getMessageRaw, moveMessages, trashMessages, reportJunk,
  deleteForever, setFlags, emptyFolder, archiveRead, countFolder, getFolderByType,
  getOrCreateCustomFolder, ensureSystemFolders, makeSnippet, listScheduledMessages,
} from '../mail/mailstore.js';
import { normalizePattern, setSenderRule } from '../mail/antispam.js';
import { sendMessage } from '../mail/outbound.js';
import { resolveRcpt } from '../mail/delivery.js';
import { listUserSubscriptions, executeUnsubscribe, undoUnsubscribe, parseUnsubscribeTargets } from '../mail/subscriptions.js';

const router = Router();

// ---------- 文件夹 ----------
router.get('/folders', requireAuth(), (req, res) => {
  ensureSystemFolders(req.user.id);
  const folders = q.all('SELECT * FROM folders WHERE user_id = ? ORDER BY sort_order, id', req.user.id);
  const result = folders.map(f => {
    const c = q.get(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread, SUM(CASE WHEN is_starred = 1 THEN 1 ELSE 0 END) AS starred FROM messages WHERE user_id = ? AND folder_id = ?",
      req.user.id, f.id
    );
    return { ...f, total: c.total || 0, unread: c.unread || 0, starred: c.starred || 0 };
  });
  const drafts = result.find(f => f.type === 'drafts');
  const scheduledCount = drafts
    ? q.get('SELECT COUNT(*) AS c FROM messages WHERE user_id = ? AND folder_id = ? AND is_draft = 1 AND scheduled_at IS NOT NULL', req.user.id, drafts.id).c
    : 0;
  res.json({ folders: result, scheduledCount });
});

router.post('/folders', requireAuth(), (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 50);
  if (!name) return res.status(400).json({ error: '文件夹名称不能为空' });
  if (q.get('SELECT id FROM folders WHERE user_id = ? AND name = ?', req.user.id, name)) {
    return res.status(409).json({ error: '同名文件夹已存在' });
  }
  getOrCreateCustomFolder(req.user.id, name);
  logAudit(req, 'folder.create', name);
  res.json({ ok: true });
});

router.patch('/folders/:id', requireAuth(), (req, res) => {
  const f = q.get('SELECT * FROM folders WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  if (!f) return res.status(404).json({ error: '文件夹不存在' });
  if (f.type !== 'custom') return res.status(400).json({ error: '系统文件夹不可重命名' });
  q.run('UPDATE folders SET name = ? WHERE id = ?', String(req.body?.name || f.name).slice(0, 50), f.id);
  res.json({ ok: true });
});

router.delete('/folders/:id', requireAuth(), (req, res) => {
  const f = q.get('SELECT * FROM folders WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  if (!f) return res.status(404).json({ error: '文件夹不存在' });
  if (f.type !== 'custom') return res.status(400).json({ error: '系统文件夹不可删除' });
  const trash = getFolderByType(req.user.id, 'trash');
  q.run('UPDATE messages SET folder_id = ? WHERE folder_id = ?', trash.id, f.id);
  q.run('DELETE FROM folders WHERE id = ?', f.id);
  res.json({ ok: true });
});

// ---------- 邮件列表 / 搜索 ----------
router.get('/messages', requireAuth(), (req, res) => {
  const { folderId, q: search, correspondent, page = '1', pageSize = '50', starred, unread } = req.query;
  if (correspondent) {
    const results = searchCorrespondence(req.user.id, String(correspondent));
    return res.json({ messages: results, total: results.length, searchAll: true, correspondent: String(correspondent) });
  }
  if (search) {
    const results = searchAllFolders(req.user.id, String(search));
    return res.json({ messages: results.slice(0, 200), total: results.length, searchAll: true });
  }
  const fid = parseInt(folderId);
  const folder = fid
    ? q.get('SELECT * FROM folders WHERE id = ? AND user_id = ?', fid, req.user.id)
    : getFolderByType(req.user.id, 'inbox');
  if (!folder) return res.status(404).json({ error: '文件夹不存在' });
  const limit = Math.max(1, Math.min(200, parseInt(pageSize) || 50));
  const offset = (Math.max(1, parseInt(page) || 1) - 1) * limit;
  const messages = listMessages(req.user.id, folder.id, {
    offset, limit, q: String(search || ''),
    starred: starred === '1', unread: unread === '1',
  });
  const counts = countFolder(req.user.id, folder.id, starred === '1', unread === '1');
  res.json({ messages, total: counts.total, folder });
});

router.get('/search', requireAuth(), (req, res) => {
  const qstr = String(req.query.q || '').trim();
  if (!qstr) return res.json({ messages: [] });
  res.json({ messages: searchAllFolders(req.user.id, qstr) });
});

// ---------- 线程 ----------
router.get('/threads/:id', requireAuth(), (req, res) => {
  const rows = q.all(
    `SELECT m.id, m.subject, m.from_name, m.from_addr, m.delivered_at, m.is_read, f.type AS folder_type
     FROM messages m JOIN folders f ON f.id = m.folder_id
     WHERE m.user_id = ? AND m.thread_id = ? ORDER BY m.delivered_at ASC`,
    req.user.id, req.params.id
  );
  res.json({ messages: rows });
});

// ---------- 详情 ----------
router.get('/messages/:id', requireAuth(), (req, res) => {
  const m = getMessageFull(req.user.id, parseInt(req.params.id));
  if (!m) return res.status(404).json({ error: '邮件不存在' });
  // 打开即标已读（peek=1 时只看不标，用于预览）
  if (!m.is_read && req.query.peek !== '1' && !m.is_draft) {
    setFlags(req.user.id, [m.id], { is_read: true });
    m.is_read = 1;
  }
  if (!m.is_draft && m.from_addr) {
    const rawRow = (!m.list_unsubscribe) ? q.get('SELECT raw_eml FROM messages WHERE id = ?', m.id) : null;
    m.unsubscribe = parseUnsubscribeTargets({
      listUnsubscribe: m.list_unsubscribe,
      listUnsubscribePost: m.list_unsubscribe_post,
      bodyHtml: m.body_html,
      rawEml: rawRow?.raw_eml || '',
    });
    const unsub = q.get('SELECT unsubscribed_at FROM unsubscribed_senders WHERE user_id = ? AND sender_addr = ?', req.user.id, String(m.from_addr).trim().toLowerCase());
    m.unsubscribed = !!unsub;
  }
  res.json({ message: m });
});

router.post('/messages/:id/read', requireAuth(), (req, res) => {
  setFlags(req.user.id, [parseInt(req.params.id)], { is_read: req.body?.read !== false });
  res.json({ ok: true });
});

router.post('/messages/:id/flags', requireAuth(), (req, res) => {
  const flags = {};
  for (const k of ['is_read', 'is_starred', 'is_pinned', 'is_answered', 'is_forwarded']) {
    if (k in (req.body || {})) flags[k] = !!req.body[k];
  }
  setFlags(req.user.id, [parseInt(req.params.id)], flags);
  res.json({ ok: true });
});

function safeEmlFilename(subject, id) {
  const clean = String(subject || `message-${id}`).replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 80) || `message-${id}`;
  return clean.endsWith('.eml') ? clean : `${clean}.eml`;
}

router.get('/messages/:id/raw', requireAuth(), async (req, res) => {
  const id = parseInt(req.params.id);
  const raw = getMessageRaw(req.user.id, id);
  if (!raw) return res.status(404).json({ error: '邮件不存在' });
  const filename = safeEmlFilename(raw.subject, id);
  const maxPreview = 2 * 1024 * 1024;
  try {
    let text = '';
    let truncated = false;
    if (raw.file) {
      const fh = await fs.promises.open(raw.file, 'r');
      try {
        const len = Math.min(raw.size, maxPreview);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, 0);
        text = buf.subarray(0, bytesRead).toString('utf8');
        truncated = raw.size > maxPreview;
      } finally { await fh.close(); }
    } else {
      truncated = raw.buffer.length > maxPreview;
      text = raw.buffer.subarray(0, maxPreview).toString('utf8');
    }
    res.json({ raw: text, truncated, size: raw.size, filename });
  } catch {
    res.status(500).json({ error: '读取邮件原文失败' });
  }
});

router.get('/messages/:id/eml', requireAuth(), async (req, res) => {
  const id = parseInt(req.params.id);
  const raw = getMessageRaw(req.user.id, id);
  if (!raw) return res.status(404).json({ error: '邮件不存在' });
  const filename = safeEmlFilename(raw.subject, id);
  res.setHeader('Content-Type', 'message/rfc822; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Content-Length', raw.size);
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (raw.file) await pipeline(fs.createReadStream(raw.file), res);
    else res.end(raw.buffer);
  } catch {
    if (!res.headersSent && !res.destroyed) res.status(500).json({ error: '导出 EML 失败' });
  }
});

router.post('/messages/:id/block', requireAuth(), (req, res) => {
  const id = parseInt(req.params.id);
  const m = q.get('SELECT id, from_addr, folder_id FROM messages WHERE id = ? AND user_id = ?', id, req.user.id);
  if (!m) return res.status(404).json({ error: '邮件不存在' });
  const sender = normalizePattern(m.from_addr);
  if (!sender || !sender.includes('@')) return res.status(400).json({ error: '该邮件没有可拒收的发件人地址' });
  setSenderRule(req.user.id, sender, false);
  const junk = getFolderByType(req.user.id, 'junk');
  if (junk && m.folder_id !== junk.id) {
    moveMessages(req.user.id, [m.id], junk.id);
    q.run("UPDATE messages SET spam_reason = 'blocked' WHERE id = ? AND user_id = ?", m.id, req.user.id);
  }
  logAudit(req, 'mail.block_sender', `拒收发件人 ${sender} (msg#${m.id})`);
  res.json({ ok: true, blocked: sender });
});

router.post('/messages/:id/report', requireAuth(), (req, res) => {
  const id = parseInt(req.params.id);
  const m = q.get('SELECT id, from_addr, subject, spam_score, folder_id FROM messages WHERE id = ? AND user_id = ?', id, req.user.id);
  if (!m) return res.status(404).json({ error: '邮件不存在' });
  const changed = reportJunk(req.user.id, [m.id], true);
  if (!changed) {
    const sender = normalizePattern(m.from_addr);
    if (sender && sender.includes('@')) setSenderRule(req.user.id, sender, false);
    const junk = getFolderByType(req.user.id, 'junk');
    if (junk && m.folder_id !== junk.id) moveMessages(req.user.id, [m.id], junk.id);
    q.run("UPDATE messages SET spam_reason = 'reported' WHERE id = ? AND user_id = ?", m.id, req.user.id);
  }
  logAudit(req, 'mail.report_abuse', `举报垃圾/滥用邮件 msg#${m.id} from=${m.from_addr} subject="${String(m.subject || '').slice(0, 80)}" score=${m.spam_score}`);
  res.json({ ok: true });
});

// ---------- 批量操作 ----------
router.post('/messages/batch', requireAuth(), (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(Number).filter(Number.isSafeInteger))] : [];
  const action = req.body?.action;
  if (!ids.length) return res.status(400).json({ error: '未选择邮件' });
  switch (action) {
    case 'read': setFlags(req.user.id, ids, { is_read: true }); break;
    case 'unread': setFlags(req.user.id, ids, { is_read: false }); break;
    case 'star': setFlags(req.user.id, ids, { is_starred: true }); break;
    case 'unstar': setFlags(req.user.id, ids, { is_starred: false }); break;
    case 'pin': setFlags(req.user.id, ids, { is_pinned: true }); break;
    case 'unpin': setFlags(req.user.id, ids, { is_pinned: false }); break;
    case 'junk':
    case 'not_junk': {
      const changed = reportJunk(req.user.id, ids, action === 'junk');
      if (!changed) return res.status(400).json({ error: '请选择符合条件的邮件' });
      logAudit(req, 'mail.batch', `${action} ${changed} 封`);
      return res.json({ ok: true, changed });
    }
    case 'move': moveMessages(req.user.id, ids, parseInt(req.body?.folderId)); break;
    case 'trash': trashMessages(req.user.id, ids); break;
    case 'delete_forever': deleteForever(req.user.id, ids); break;
    default: return res.status(400).json({ error: '未知操作' });
  }
  logAudit(req, 'mail.batch', `${action} ${ids.length} 封`);
  res.json({ ok: true });
});

// ---------- 草稿 ----------
router.post('/drafts', requireAuth(), (req, res) => {
  const b = req.body || {};
  const draftsFolder = getFolderByType(req.user.id, 'drafts');
  q.run(
    `INSERT INTO messages(user_id, folder_id, message_id, in_reply_to, refs, from_name, from_addr, to_addrs, cc_addrs, bcc_addrs,
       subject, body_text, body_html, snippet, size, is_draft, is_read, delivered_at, scheduled_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    req.user.id, draftsFolder.id, `<draft-${Date.now()}-${Math.random().toString(36).slice(2)}@draft>`,
    b.inReplyTo || '', b.references || '',
    req.user.display_name, req.user.address, b.to || '', b.cc || '', b.bcc || '',
    b.subject || '', b.text || '', b.html || '', makeSnippet(b.text, b.html),
    (b.text || '').length + (b.html || '').length, 1, 1, now(), b.scheduledAt ? parseInt(b.scheduledAt) : null
  );
  const draftId = q.get('SELECT last_insert_rowid() AS id').id;
  res.json({ draftId });
});

router.put('/drafts/:id', requireAuth(), (req, res) => {
  const b = req.body || {};
  const d = q.get('SELECT * FROM messages WHERE id = ? AND user_id = ? AND is_draft = 1', req.params.id, req.user.id);
  if (!d) return res.status(404).json({ error: '草稿不存在' });
  const nextScheduled = 'scheduledAt' in b
    ? (b.scheduledAt ? parseInt(b.scheduledAt) : null)
    : d.scheduled_at;
  q.run(
    `UPDATE messages SET to_addrs = ?, cc_addrs = ?, bcc_addrs = ?, subject = ?, body_text = ?, body_html = ?,
       snippet = ?, in_reply_to = ?, refs = ?, scheduled_at = ? WHERE id = ?`,
    b.to || '', b.cc || '', b.bcc || '', b.subject || '', b.text || '', b.html || '',
    makeSnippet(b.text, b.html),
    b.inReplyTo !== undefined ? (b.inReplyTo || '') : d.in_reply_to,
    b.references !== undefined ? (b.references || '') : d.refs,
    nextScheduled, d.id
  );
  res.json({ ok: true });
});

// ---------- 定时发送管理 ----------
router.get('/scheduled', requireAuth(), (req, res) => {
  const messages = listScheduledMessages(req.user.id);
  res.json({ messages, total: messages.length });
});

router.patch('/scheduled/:id', requireAuth(), (req, res) => {
  const d = q.get('SELECT * FROM messages WHERE id = ? AND user_id = ? AND is_draft = 1', req.params.id, req.user.id);
  if (!d) return res.status(404).json({ error: '定时邮件不存在' });
  const b = req.body || {};
  if (b.cancel) {
    q.run("UPDATE messages SET scheduled_at = NULL, send_status = '', send_error = '' WHERE id = ? AND user_id = ?", d.id, req.user.id);
    logAudit(req, 'mail.schedule_cancel', `取消定时发送 msg#${d.id} subject="${d.subject}"`);
    return res.json({ ok: true, cancelled: true });
  }
  const when = parseInt(b.scheduledAt);
  if (!when || Number.isNaN(when) || when < Date.now() - 5000) {
    return res.status(400).json({ error: '定时发送时间无效或已过去' });
  }
  q.run("UPDATE messages SET scheduled_at = ?, send_status = '', send_error = '' WHERE id = ? AND user_id = ?", when, d.id, req.user.id);
  logAudit(req, 'mail.schedule_update', `修改定时发送 msg#${d.id} at=${new Date(when).toISOString()}`);
  res.json({ ok: true, scheduledAt: when });
});

router.post('/scheduled/:id/send-now', requireAuth(), async (req, res) => {
  const d = q.get('SELECT * FROM messages WHERE id = ? AND user_id = ? AND is_draft = 1', req.params.id, req.user.id);
  if (!d) return res.status(404).json({ error: '定时邮件不存在' });
  try {
    const atts = q.all('SELECT * FROM attachments WHERE message_id = ? AND user_id = ?', d.id, req.user.id)
      .map(a => ({ filename: a.filename, path: a.path, size: a.size, contentType: a.content_type, cid: a.content_id || undefined }));
    const result = await sendMessage(req.user, {
      to: d.to_addrs, cc: d.cc_addrs, bcc: d.bcc_addrs,
      subject: d.subject, html: d.body_html, text: d.body_text,
      inReplyTo: d.in_reply_to, references: d.refs,
    }, atts, d.id);
    logAudit(req, 'mail.schedule_send_now', `立即发送定时邮件 subject="${d.subject}"`);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- 邮箱订阅管理（Gmail 风格） ----------
router.get('/subscriptions', requireAuth(), (req, res) => {
  const { q: search = '', filter = 'active', sort = 'count' } = req.query;
  res.json(listUserSubscriptions(req.user.id, { q: String(search), filter: String(filter), sort: String(sort) }));
});

router.post('/subscriptions/unsubscribe', requireAuth(), async (req, res) => {
  try {
    const b = req.body || {};
    const result = await executeUnsubscribe(req.user, {
      senderAddr: b.senderAddr,
      senderName: b.senderName,
      blockFuture: b.blockFuture !== false,
      futureAction: ['trash', 'junk', 'archive'].includes(b.futureAction) ? b.futureAction : 'trash',
      deleteExisting: !!b.deleteExisting,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/subscriptions/resubscribe', requireAuth(), (req, res) => {
  try {
    const result = undoUnsubscribe(req.user.id, req.body?.senderAddr);
    logAudit(req, 'mail.resubscribe', `恢复订阅 ${result.senderAddr}`);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/subscriptions/purge', requireAuth(), (req, res) => {
  const addr = normalizePattern(req.body?.senderAddr);
  if (!addr || !addr.includes('@')) return res.status(400).json({ error: '无效的发件人地址' });
  const ids = q.all(
    `SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id
     WHERE m.user_id = ? AND LOWER(m.from_addr) = ? AND m.is_draft = 0 AND f.type NOT IN ('sent', 'drafts', 'trash')`,
    req.user.id, addr
  ).map(r => r.id);
  if (ids.length) trashMessages(req.user.id, ids);
  logAudit(req, 'mail.subscription_purge', `清理订阅历史邮件 sender=${addr} count=${ids.length}`);
  res.json({ ok: true, moved: ids.length });
});

router.delete('/drafts/:id', requireAuth(), (req, res) => {
  const d = q.get('SELECT * FROM messages WHERE id = ? AND user_id = ? AND is_draft = 1', req.params.id, req.user.id);
  if (!d) return res.status(404).json({ error: '草稿不存在' });
  q.run('DELETE FROM attachments WHERE message_id = ?', d.id);
  q.run('DELETE FROM messages WHERE id = ?', d.id);
  res.json({ ok: true });
});

// ---------- 附件 ----------
// 附件落盘前预留空间，防止同一用户并行上传绕过配额。发送时再按整封编码后的大小校验。
const pendingBytes = new Map();
function reserveUpload(userId, size) {
  const { available } = q.get(`SELECT quota_bytes - used_bytes - COALESCE((
    SELECT SUM(a.size) FROM attachments a JOIN messages m ON m.id = a.message_id
    WHERE m.user_id = users.id AND m.is_draft = 1), 0) AS available FROM users WHERE id = ?`, userId);
  const total = (pendingBytes.get(userId) || 0) + size;
  if (total > available) return false;
  pendingBytes.set(userId, total);
  return true;
}

// 浏览器按原始字节流上传，仍兼容旧客户端的 JSON + base64。
router.post('/attachments', requireAuth(), async (req, res) => {
  const binary = req.is('application/octet-stream');
  const { draftId, filename, contentType, data } = (binary ? req.query : req.body) || {};
  if (typeof filename !== 'string' || !filename || (!binary && !data)) return res.status(400).json({ error: '参数缺失' });
  if (draftId && !q.get('SELECT id FROM messages WHERE id = ? AND user_id = ? AND is_draft = 1', Number(draftId), req.user.id)) {
    return res.status(404).json({ error: '草稿不存在' });
  }
  const maxMB = Math.max(1, parseInt(getSetting('max_attachment_mb', '25')) || 25);
  const maxBytes = maxMB * 1024 * 1024;
  const a = { filename, contentType: /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType : 'application/octet-stream' };
  let temp, reserved;
  try {
    if (!binary) a.content = Buffer.from(String(data), 'base64');
    const size = binary ? Number(req.get('content-length')) : a.content.length;
    if (!Number.isSafeInteger(size) || size < 0) return res.status(411).json({ error: '需要附件大小' });
    if (size > maxBytes) return res.status(413).json({ error: `附件超过大小上限（${maxMB} MiB）` });
    if (!reserveUpload(req.user.id, size)) return res.status(413).json({ error: '邮箱剩余空间不足，请清理草稿或联系管理员提高邮箱配额' });
    reserved = size;
    if (binary) {
      const dir = path.join(config.filesDir, String(req.user.id));
      await fs.promises.mkdir(dir, { recursive: true });
      temp = path.join(dir, randomUUID());
      req.setTimeout(120000, () => req.destroy());
      await pipeline(req, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
      req.setTimeout(0);
      Object.assign(a, { path: temp, size });
    }
    const saved = await persistAttachment(req.user.id, a);
    const targetMid = draftId ? Number(draftId) : draftMessageId(req.user.id);
    const info = q.run(
      'INSERT INTO attachments(message_id, user_id, filename, content_type, size, path, content_id, is_inline, created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      targetMid, req.user.id,
      saved.filename, saved.contentType, saved.size, saved.path, saved.contentId, 0, now()
    );
    q.run('UPDATE messages SET has_attachments = 1 WHERE id = ? AND user_id = ?', targetMid, req.user.id);
    if (saved.path === temp) temp = null;
    res.json({ id: info.lastInsertRowid, filename: saved.filename, size: saved.size });
  } catch {
    res.status(502).json({ error: '附件存储失败，请检查空间或远程存储配置' });
  } finally {
    if (reserved !== undefined) {
      const left = (pendingBytes.get(req.user.id) || 0) - reserved;
      if (left) pendingBytes.set(req.user.id, left);
      else pendingBytes.delete(req.user.id);
    }
    if (temp) await fs.promises.unlink(temp).catch(() => {});
  }
});

// 无草稿时上传的附件挂到一个隐藏草稿上
function draftMessageId(userId) {
  const draftsFolder = getFolderByType(userId, 'drafts');
  q.run(
    `INSERT INTO messages(user_id, folder_id, message_id, subject, is_draft, is_read, delivered_at)
     VALUES(?,?,?,?,1,1,?)`,
    userId, draftsFolder.id, `<draft-${Date.now()}@upload>`, '(附件暂存)', now()
  );
  return q.get('SELECT last_insert_rowid() AS id').id;
}

for (const mode of ['download', 'inline']) {
  router.get('/attachments/:id/' + mode, requireAuth(), async (req, res) => {
    const a = q.get('SELECT * FROM attachments WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!a) return res.status(404).json({ error: '附件不存在' });
    const inline = mode === 'inline' && /^image\/(png|gif|jpe?g|webp|avif)$/i.test(a.content_type);
    try {
      const stream = await attachmentStream(a.path);
      res.setHeader('Content-Type', inline ? a.content_type : 'application/octet-stream');
      res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
      res.setHeader('Content-Length', a.size);
      res.setHeader('Cache-Control', 'private, no-store');
      await pipeline(stream, res);
    } catch {
      if (!res.headersSent && !res.destroyed) res.status(502).json({ error: '附件读取失败' });
    }
  });
}

router.delete('/attachments/:id', requireAuth(), (req, res) => {
  const att = q.get('SELECT message_id FROM attachments WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  q.run('DELETE FROM attachments WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  if (att) {
    const left = q.get('SELECT COUNT(*) AS c FROM attachments WHERE message_id = ?', att.message_id).c;
    q.run('UPDATE messages SET has_attachments = ? WHERE id = ? AND user_id = ?', left > 0 ? 1 : 0, att.message_id, req.user.id);
  }
  res.json({ ok: true });
});

// ---------- 发送 ----------
router.post('/send', requireAuth(), async (req, res) => {
  const b = req.body || {};
  try {
    const draftId = b.draftId ? parseInt(b.draftId) : null;
    for (const id of [b.draftId, b.attachmentDraftId].filter(Boolean)) {
      if (!Number.isSafeInteger(Number(id)) || !q.get('SELECT id FROM messages WHERE id = ? AND user_id = ? AND is_draft = 1', Number(id), req.user.id)) {
        return res.status(404).json({ error: '草稿不存在' });
      }
    }

    // 定时发送：更新草稿的 scheduled_at，由调度器到点发出
    if (b.scheduledAt) {
      const when = parseInt(b.scheduledAt);
      if (Number.isNaN(when) || when < Date.now() - 5000) {
        return res.status(400).json({ error: '定时发送时间无效或已过去' });
      }
      if (!String(b.to || '').trim() && !String(b.cc || '').trim() && !String(b.bcc || '').trim()) {
        return res.status(400).json({ error: '请至少填写一个收件人' });
      }
      let sid = draftId;
      if (!sid) {
        const draftsFolder = getFolderByType(req.user.id, 'drafts');
        q.run(
          `INSERT INTO messages(user_id, folder_id, message_id, in_reply_to, refs, from_name, from_addr, to_addrs, cc_addrs, bcc_addrs,
             subject, body_text, body_html, snippet, size, is_draft, is_read, delivered_at, scheduled_at, send_status, send_error)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1,?,?,'','')`,
          req.user.id, draftsFolder.id, `<draft-${Date.now()}@sched>`, b.inReplyTo || '', b.references || '',
          req.user.display_name, req.user.address,
          b.to || '', b.cc || '', b.bcc || '', b.subject || '', b.text || '', b.html || '',
          makeSnippet(b.text, b.html), (b.text || '').length + (b.html || '').length, now(), when
        );
        sid = q.get('SELECT last_insert_rowid() AS id').id;
      } else {
        q.run(
          `UPDATE messages SET scheduled_at = ?, send_status = '', send_error = '', to_addrs = ?, cc_addrs = ?, bcc_addrs = ?,
             subject = ?, body_text = ?, body_html = ?, snippet = ?, in_reply_to = COALESCE(NULLIF(?, ''), in_reply_to),
             refs = COALESCE(NULLIF(?, ''), refs)
           WHERE id = ? AND user_id = ?`,
          when, b.to || '', b.cc || '', b.bcc || '', b.subject || '', b.text || '', b.html || '',
          makeSnippet(b.text, b.html), b.inReplyTo || '', b.references || '', sid, req.user.id
        );
      }
      // 附件挂到该草稿
      if (b.attachmentDraftId && b.attachmentDraftId !== sid) {
        q.run('UPDATE attachments SET message_id = ? WHERE message_id = ? AND user_id = ?', sid, b.attachmentDraftId, req.user.id);
      }
      const hasAtt = q.get('SELECT COUNT(*) AS c FROM attachments WHERE message_id = ?', sid).c > 0 ? 1 : 0;
      q.run('UPDATE messages SET has_attachments = ? WHERE id = ?', hasAtt, sid);
      logAudit(req, 'mail.schedule', `定时发送 subject="${b.subject}" at=${new Date(when).toISOString()}`);
      return res.json({ scheduled: true, draftId: sid, scheduledAt: when });
    }

    // 立即发送：收集附件（草稿中已上传的）
    let attachments = [];
    const sourceId = draftId || b.attachmentDraftId;
    if (sourceId) {
      attachments = q.all('SELECT * FROM attachments WHERE message_id = ?', sourceId)
        .filter(a => a.user_id === req.user.id)
        .map(a => ({ filename: a.filename, path: a.path, size: a.size, contentType: a.content_type, cid: a.content_id || undefined }));
    }
    const result = await sendMessage(req.user, {
      to: b.to, cc: b.cc, bcc: b.bcc, subject: b.subject,
      html: b.html, text: b.text, inReplyTo: b.inReplyTo, references: b.references,
    }, attachments, sourceId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------- 整理 ----------
router.post('/archive-read', requireAuth(), (req, res) => {
  const n = archiveRead(req.user.id);
  res.json({ archived: n });
});

router.post('/folders/:type/empty', requireAuth(), (req, res) => {
  const type = String(req.params.type);
  if (!['trash', 'junk'].includes(type)) return res.status(400).json({ error: '仅支持清空垃圾箱/垃圾邮件' });
  const n = emptyFolder(req.user.id, type);
  logAudit(req, 'mail.empty_folder', `${type} 清空 ${n} 封`);
  res.json({ deleted: n });
});

// ---------- 自动补全（联系人 + 本域用户）----------
router.get('/autocomplete', requireAuth(), (req, res) => {
  const term = `%${String(req.query.q || '')}%`;
  const contacts = q.all(
    'SELECT name, email FROM contacts WHERE user_id = ? AND (name LIKE ? OR email LIKE ?) LIMIT 8',
    req.user.id, term, term
  );
  const directory = q.all(
    "SELECT display_name AS name, address AS email FROM users WHERE status = 'active' AND (address LIKE ? OR display_name LIKE ?) LIMIT 5",
    term, term
  );
  const seen = new Set();
  const merged = [];
  for (const c of [...contacts, ...directory]) {
    if (!seen.has(c.email)) { seen.add(c.email); merged.push(c); }
  }
  res.json({ suggestions: merged.slice(0, 10) });
});

export default router;
