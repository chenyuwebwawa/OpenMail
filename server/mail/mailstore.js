// 邮件存储引擎：文件夹、线程聚合、投递入库、过滤规则、搜索、配额
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { db, q, now } from '../db.js';
import { config } from '../config.js';
import { evaluateRecipientSpam, normalizePattern, setSenderRule } from './antispam.js';

// 邮件事件总线（IMAP IDLE 等实时通知用）
export const mailEvents = new EventEmitter();
mailEvents.setMaxListeners(100);

// ---------- 文件夹 ----------
export function ensureSystemFolders(userId) {
  const types = ['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive'];
  const names = { inbox: '收件箱', sent: '已发送', drafts: '草稿箱', trash: '垃圾箱', junk: '垃圾邮件', archive: '归档' };
  for (const t of types) {
    const row = q.get('SELECT id FROM folders WHERE user_id = ? AND type = ?', userId, t);
    if (!row) {
      q.run('INSERT INTO folders(user_id, name, type, sort_order) VALUES(?,?,?,?)', userId, names[t], t, types.indexOf(t));
    }
  }
}

export function getFolderByType(userId, type) {
  return q.get('SELECT * FROM folders WHERE user_id = ? AND type = ?', userId, type);
}

export function getOrCreateCustomFolder(userId, name) {
  ensureSystemFolders(userId);
  const row = q.get('SELECT * FROM folders WHERE user_id = ? AND name = ?', userId, name);
  if (row) return row;
  q.run('INSERT INTO folders(user_id, name, type, sort_order) VALUES(?,?,?,?)', userId, name, 'custom', 100);
  return q.get('SELECT * FROM folders WHERE user_id = ? AND name = ?', userId, name);
}

// ---------- 线程聚合 ----------
function normalizeSubject(s) {
  return String(s || '')
    .replace(/^(?:(?:re|fwd?|aw|fw)\s*(?:\[\d+\])?\s*:\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// 通过 References / In-Reply-To 链路或规范化主题聚合会话
export function resolveThread(userId, { messageId, inReplyTo, references, subject }) {
  const refList = String(references || '').split(/\s+/).filter(Boolean);
  if (inReplyTo) refList.push(inReplyTo);
  for (const ref of refList) {
    const m = q.get(
      'SELECT thread_id FROM messages WHERE user_id = ? AND message_id = ? AND thread_id IS NOT NULL LIMIT 1',
      userId, ref
    );
    if (m) return m.thread_id;
  }
  const norm = normalizeSubject(subject);
  if (norm) {
    // 同一用户的同主题未回消息 → 视为同一线程（便于追踪）
    const t = q.get(
      `SELECT m.thread_id AS tid FROM messages m JOIN threads th ON th.id = m.thread_id
       WHERE m.user_id = ? AND th.subject = ? ORDER BY m.id DESC LIMIT 1`,
      userId, norm
    );
    if (t) return t.tid;
  }
  q.run('INSERT INTO threads(user_id, subject, created_at) VALUES(?,?,?)', userId, norm, now());
  return q.get('SELECT last_insert_rowid() AS id').id;
}

// ---------- 配额 ----------
export function quotaExceeded(userId, incomingBytes) {
  const u = q.get('SELECT quota_bytes, used_bytes FROM users WHERE id = ?', userId);
  if (!u) return true;
  return u.used_bytes + incomingBytes > u.quota_bytes;
}

function addUsage(userId, delta) {
  q.run('UPDATE users SET used_bytes = MAX(0, used_bytes + ?) WHERE id = ?', delta, userId);
}

// ---------- 附件 ----------
export function saveAttachmentBuffer(userId, filename, contentType, buf, contentId = '') {
  const dir = path.join(config.filesDir, String(userId));
  fs.mkdirSync(dir, { recursive: true });
  const fname = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${path.extname(filename || '').slice(0, 20)}`;
  const fp = path.join(dir, fname);
  fs.writeFileSync(fp, buf);
  return { filename: filename || 'unnamed', contentType: contentType || 'application/octet-stream', size: buf.length, path: fp, contentId };
}

// ---------- 过滤规则 ----------
export function applyUserFilters(userId, meta) {
  const rules = q.all('SELECT * FROM filters WHERE user_id = ? AND enabled = 1 ORDER BY priority DESC, id ASC', userId);
  const res = { folderId: null, isRead: 0, isStarred: 0, isJunk: 0 };
  const hit = (rule) => {
    const fieldMap = { from: meta.fromAddr, to: meta.toAddrs, subject: meta.subject };
    const target = String(fieldMap[rule.field] || '').toLowerCase();
    const value = String(rule.value || '').toLowerCase();
    if (rule.operator === 'contains') return target.includes(value);
    if (rule.operator === 'starts_with') return target.startsWith(value);
    if (rule.operator === 'equals') return target === value;
    return false;
  };
  for (const r of rules) {
    if (!hit(r)) continue;
    if (r.action === 'move_to' && r.folder_id) {
      const f = q.get('SELECT id FROM folders WHERE id = ? AND user_id = ?', r.folder_id, userId);
      if (f) res.folderId = f.id;
    } else if (r.action === 'mark_read') res.isRead = 1;
    else if (r.action === 'star') res.isStarred = 1;
    else if (r.action === 'mark_junk') res.isJunk = 1;
  }
  return res;
}

// ---------- 写入邮件（投递 / 发送共用）----------
export function makeSnippet(text, html) {
  const src = text || String(html || '').replace(/<[^>]+>/g, ' ');
  return src.replace(/\s+/g, ' ').trim().slice(0, 180);
}

/**
 * 将一封已解析的邮件写入指定用户邮箱。
 * meta: { fromName, fromAddr, toAddrs, ccAddrs, bccAddrs, replyTo, subject,
 *         messageId, inReplyTo, references, date, rawEml, spamScore, authResults, flags }
 * attachments: [{filename, contentType, size, path, contentId, isInline}]
 */
export function storeMessage(userId, meta, attachments = [], opts = {}) {
  ensureSystemFolders(userId);

  if (quotaExceeded(userId, meta.size || 0) && !opts.ignoreQuota) {
    throw Object.assign(new Error('mailbox quota exceeded'), { code: 'QUOTA' });
  }

  const filterRes = opts.skipFilters
    ? { folderId: null, isRead: 0, isStarred: 0, isJunk: 0 }
    : applyUserFilters(userId, meta);

  const spamEval = opts.skipFilters || opts.folderId || opts.isDraft
    ? { reason: '', effectiveScore: meta.spamScore ?? 0 }
    : evaluateRecipientSpam(userId, meta, filterRes);
  const reason = spamEval.reason;
  const folderId = opts.isDraft ? getFolderByType(userId, 'drafts').id
    : reason ? getFolderByType(userId, 'junk').id
    : opts.folderId || filterRes.folderId || getFolderByType(userId, opts.folderType || 'inbox').id;

  const threadId = opts.noThread ? null : resolveThread(userId, meta);
  const score = spamEval.effectiveScore ?? (meta.spamScore ?? 0);
  const aiReasonDetail = meta.aiSpam?.reason || meta.aiSpam?.verdict || '';
  const spamReasonText = reason === 'ai'
    ? ('ai: ' + [aiReasonDetail, meta.spamDetails].filter(Boolean).join(' · '))
    : (reason === 'score' && meta.spamDetails ? 'score: ' + meta.spamDetails : reason);
  const aiSpamInfo = meta.aiSpamInfo || (meta.aiSpam ? JSON.stringify(meta.aiSpam) : '');

  const ts = meta.date || now();
  // 分配文件夹内递增 UID（IMAP 用）
  const frow = q.get('SELECT uid_next FROM folders WHERE id = ?', folderId);
  const uid = frow ? frow.uid_next : 1;
  q.run('UPDATE folders SET uid_next = uid_next + 1 WHERE id = ?', folderId);
  q.run(
    `INSERT INTO messages(user_id, folder_id, thread_id, uid, message_id, in_reply_to, refs,
       from_name, from_addr, to_addrs, cc_addrs, bcc_addrs, reply_to, subject, snippet,
       body_text, body_html, raw_eml, raw_path, size, is_read, is_starred, has_attachments,
       spam_score, spam_reason, ai_spam_info, auth_results, delivered_at, scheduled_at, is_draft, send_status,
       list_unsubscribe, list_unsubscribe_post, list_id, is_subscription)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    userId, folderId, threadId, uid, meta.messageId || '', meta.inReplyTo || '', [].concat(meta.references || []).join(' '),
    meta.fromName || '', meta.fromAddr || '', meta.toAddrs || '', meta.ccAddrs || '', meta.bccAddrs || '',
    meta.replyTo || '', meta.subject || '', makeSnippet(meta.bodyText, meta.bodyHtml),
    meta.bodyText || '', meta.bodyHtml || '', opts.rawEml || meta.rawEml || null, opts.rawPath || null, meta.size || 0,
    filterRes.isRead || (opts.isRead ? 1 : 0), filterRes.isStarred || 0,
    attachments.length > 0 ? 1 : 0,
    score, spamReasonText, aiSpamInfo, meta.authResults || '', ts, meta.scheduledAt || null,
    opts.isDraft ? 1 : 0, opts.sendStatus || '',
    meta.listUnsubscribe || '', meta.listUnsubscribePost || '', meta.listId || '', meta.isSubscription ? 1 : 0
  );
  const msgId = q.get('SELECT last_insert_rowid() AS id').id;

  for (const a of attachments) {
    q.run(
      'INSERT INTO attachments(message_id, user_id, filename, content_type, size, path, content_id, is_inline, created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      msgId, userId, a.filename, a.contentType, a.size, a.path, a.contentId || '', a.isInline ? 1 : 0, now()
    );
  }
  addUsage(userId, (meta.size || 0));
  mailEvents.emit('stored', { userId, folderId, messageId: msgId });
  return msgId;
}

// ---------- 列表 / 搜索 ----------
// 列表不需要正文和可能包含数十 MiB 附件的 MIME 报文。
const listColumns = `m.id, m.user_id, m.folder_id, m.thread_id, m.uid, m.message_id,
  m.from_name, m.from_addr, m.to_addrs, m.cc_addrs, m.subject, m.snippet, m.size,
  m.is_read, m.is_starred, m.is_pinned, m.is_answered, m.is_forwarded, m.is_draft, m.has_attachments,
  m.spam_score, m.spam_reason, m.ai_spam_info, CASE WHEN m.auth_results LIKE '%undefined=undefined%'
    THEN 'unavailable' ELSE m.auth_results END AS auth_results,
  m.delivered_at, m.scheduled_at, m.send_status, m.send_error,
  m.list_unsubscribe, m.list_unsubscribe_post, m.list_id, m.is_subscription`;

export function listMessages(userId, folderId, { offset = 0, limit = 50, q: search = '', starred = false, unread = false, threadMode = false } = {}) {
  let sql = `SELECT ${listColumns} FROM messages m WHERE m.user_id = ? AND m.folder_id = ?`;
  const args = [userId, folderId];
  if (search) {
    sql += ` AND (m.subject LIKE ? OR m.from_addr LIKE ? OR m.from_name LIKE ? OR m.to_addrs LIKE ? OR m.body_text LIKE ? OR m.snippet LIKE ?)`;
    const like = `%${search}%`;
    args.push(like, like, like, like, like, like);
  }
  if (starred) sql += ' AND m.is_starred = 1';
  if (unread) sql += ' AND m.is_read = 0';
  sql += ' ORDER BY m.is_pinned DESC, COALESCE(m.scheduled_at, m.delivered_at) DESC LIMIT ? OFFSET ?';
  args.push(limit, offset);
  return q.all(sql, ...args);
}

export function countFolder(userId, folderId, starred = false, unread = false) {
  const row = q.get(
    `SELECT COUNT(*) AS total FROM messages WHERE user_id = ? AND folder_id = ?
    ${starred ? 'AND is_starred = 1' : ''} ${unread ? 'AND is_read = 0' : ''}`,
    userId, folderId
  );
  return { total: row.total };
}

export function searchAllFolders(userId, search, limit = 100) {
  const like = `%${search}%`;
  return q.all(
    `SELECT ${listColumns}, f.name AS folder_name, f.type AS folder_type FROM messages m
     JOIN folders f ON f.id = m.folder_id
     WHERE m.user_id = ?
       AND (m.subject LIKE ? OR m.from_addr LIKE ? OR m.from_name LIKE ? OR m.to_addrs LIKE ? OR m.body_text LIKE ?)
     ORDER BY m.delivered_at DESC LIMIT ?`,
    userId, like, like, like, like, like, limit
  );
}

export function searchCorrespondence(userId, email, limit = 150) {
  const clean = String(email || '').trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, '$1');
  if (!clean) return [];
  const like = `%${clean}%`;
  return q.all(
    `SELECT ${listColumns}, f.name AS folder_name, f.type AS folder_type FROM messages m
     JOIN folders f ON f.id = m.folder_id
     WHERE m.user_id = ? AND f.type != 'trash'
       AND (LOWER(m.from_addr) = ? OR LOWER(m.to_addrs) LIKE ? OR LOWER(m.cc_addrs) LIKE ?)
     ORDER BY m.delivered_at DESC LIMIT ?`,
    userId, clean, like, like, limit
  );
}

export function getMessageRaw(userId, id) {
  const m = q.get(
    `SELECT id, subject, from_name, from_addr, to_addrs, cc_addrs, message_id, in_reply_to, refs,
            delivered_at, body_text, body_html, raw_eml, raw_path, size
     FROM messages WHERE id = ? AND user_id = ?`,
    id, userId
  );
  if (!m) return null;
  if (m.raw_path && fs.existsSync(m.raw_path)) {
    const stat = fs.statSync(m.raw_path);
    return { subject: m.subject, file: m.raw_path, size: stat.size };
  }
  if (m.raw_eml) {
    const buf = Buffer.from(m.raw_eml, 'utf8');
    return { subject: m.subject, buffer: buf, size: buf.length };
  }
  const from = m.from_name ? `"${String(m.from_name).replace(/"/g, '\\"')}" <${m.from_addr}>` : (m.from_addr || '');
  const isHtml = !!(m.body_html && !m.body_text);
  const headers = [
    `From: ${from}`,
    m.to_addrs ? `To: ${m.to_addrs}` : null,
    m.cc_addrs ? `Cc: ${m.cc_addrs}` : null,
    `Subject: ${m.subject || '(no subject)'}`,
    `Date: ${new Date(m.delivered_at || Date.now()).toUTCString()}`,
    m.message_id ? `Message-ID: ${m.message_id}` : null,
    m.in_reply_to ? `In-Reply-To: ${m.in_reply_to}` : null,
    m.refs ? `References: ${m.refs}` : null,
    'MIME-Version: 1.0',
    `Content-Type: ${isHtml ? 'text/html' : 'text/plain'}; charset=utf-8`,
  ].filter(Boolean).join('\r\n');
  const buf = Buffer.from(headers + '\r\n\r\n' + (isHtml ? m.body_html : (m.body_text || '')), 'utf8');
  return { subject: m.subject, buffer: buf, size: buf.length };
}

// ---------- 批量操作 ----------
function getMsg(userId, id) {
  return q.get(`SELECT ${listColumns}, m.in_reply_to, m.refs, m.bcc_addrs, m.reply_to, m.body_text, m.body_html
    FROM messages m WHERE m.id = ? AND m.user_id = ?`, id, userId);
}

export function moveMessages(userId, ids, destFolderId) {
  const dest = q.get('SELECT id FROM folders WHERE id = ? AND user_id = ?', destFolderId, userId);
  if (!dest) throw new Error('目标文件夹不存在');
  const ph = ids.map(() => '?').join(',');
  // 移入目标文件夹时重新分配 IMAP UID，避免与已有邮件冲突。
  const rows = q.all(`SELECT id FROM messages WHERE user_id = ? AND folder_id <> ? AND id IN (${ph})`, userId, dest.id, ...ids);
  if (!rows.length) return;
  const { uid_next } = q.get('UPDATE folders SET uid_next = uid_next + ? WHERE id = ? RETURNING uid_next', rows.length, dest.id);
  const move = db.prepare('UPDATE messages SET folder_id = ?, uid = ?, imap_deleted = 0 WHERE id = ? AND user_id = ?');
  rows.forEach((row, i) => move.run(dest.id, uid_next - rows.length + i, row.id, userId));
}

export function reportJunk(userId, ids, junk) {
  const rows = q.all(
    `SELECT m.id, m.from_addr FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE m.user_id = ? AND m.id IN (${ids.map(() => '?').join(',')}) AND m.is_draft = 0
      AND ${junk ? "f.type IN ('inbox','archive','custom')" : "f.type = 'junk'"}`,
    userId, ...ids);
  if (!rows.length) return 0;
  db.exec('BEGIN');
  try {
    const senders = new Set(rows.map(m => normalizePattern(m.from_addr)));
    for (const sender of senders) {
      if (sender.includes('@')) setSenderRule(userId, sender, !junk);
    }
    const dest = getFolderByType(userId, junk ? 'junk' : 'inbox');
    moveMessages(userId, rows.map(m => m.id), dest.id);
    for (const m of rows) {
      q.run('UPDATE messages SET spam_reason = ? WHERE id = ? AND user_id = ?', junk ? 'manual' : '', m.id, userId);
    }
    db.exec('COMMIT');
    return rows.length;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function trashMessages(userId, ids) {
  const trash = getFolderByType(userId, 'trash');
  const ph = ids.map(() => '?').join(',');
  const deleted = q.all(`SELECT id FROM messages WHERE user_id = ? AND folder_id = ? AND id IN (${ph})`, userId, trash.id, ...ids);
  if (deleted.length) deleteForever(userId, deleted.map(m => m.id));
  moveMessages(userId, ids, trash.id);
}

export function deleteForever(userId, ids) {
  const ph = ids.map(() => '?').join(',');
  const rows = q.all(`SELECT id, size FROM messages WHERE user_id = ? AND id IN (${ph})`, userId, ...ids);
  for (const r of rows) {
    q.run('DELETE FROM attachments WHERE message_id = ?', r.id);
    addUsage(userId, -r.size);
  }
  q.run(`DELETE FROM messages WHERE user_id = ? AND id IN (${ph})`, userId, ...ids);
}

export function setFlags(userId, ids, flags) {
  const ph = ids.map(() => '?').join(',');
  const sets = [];
  const args = [];
  if ('is_read' in flags) { sets.push('is_read = ?'); args.push(flags.is_read ? 1 : 0); }
  if ('is_starred' in flags) { sets.push('is_starred = ?'); args.push(flags.is_starred ? 1 : 0); }
  if ('is_pinned' in flags) { sets.push('is_pinned = ?'); args.push(flags.is_pinned ? 1 : 0); }
  if ('is_answered' in flags) { sets.push('is_answered = ?'); args.push(flags.is_answered ? 1 : 0); }
  if ('is_forwarded' in flags) { sets.push('is_forwarded = ?'); args.push(flags.is_forwarded ? 1 : 0); }
  if (!sets.length) return;
  q.run(`UPDATE messages SET ${sets.join(', ')} WHERE user_id = ? AND id IN (${ph})`, ...args, userId, ...ids);
}

export function emptyFolder(userId, folderType) {
  const f = getFolderByType(userId, folderType);
  if (!f) return 0;
  const rows = q.all('SELECT id, size FROM messages WHERE user_id = ? AND folder_id = ?', userId, f.id);
  let bytes = 0;
  for (const r of rows) bytes += r.size;
  if (rows.length) {
    const ph = rows.map(r => r.id).map(() => '?').join(',');
    q.run(`DELETE FROM attachments WHERE message_id IN (SELECT id FROM messages WHERE user_id = ? AND folder_id = ?)`, userId, f.id);
    q.run(`DELETE FROM messages WHERE user_id = ? AND folder_id = ?`, userId, f.id);
    addUsage(userId, -bytes);
  }
  return rows.length;
}

export function archiveRead(userId) {
  const inbox = getFolderByType(userId, 'inbox');
  const archive = getFolderByType(userId, 'archive');
  const ids = q.all('SELECT id FROM messages WHERE user_id = ? AND folder_id = ? AND is_read = 1 AND is_starred = 0',
    userId, inbox.id).map(row => row.id);
  for (let i = 0; i < ids.length; i += 500) moveMessages(userId, ids.slice(i, i + 500), archive.id);
  return ids.length;
}

export function getMessageFull(userId, id) {
  const m = getMsg(userId, id);
  if (!m) return null;
  m.attachments = q.all('SELECT id, filename, content_type, size, content_id, is_inline FROM attachments WHERE message_id = ?', id);
  m.tags = q.all(
    `SELECT t.id, t.name, t.color FROM tags t JOIN message_tags mt ON mt.tag_id = t.id WHERE mt.message_id = ?`, id
  );
  return m;
}

export function scheduledDue() {
  return q.all(
    `SELECT ${listColumns}, m.bcc_addrs, m.body_text, m.body_html, m.in_reply_to, m.refs
     FROM messages m JOIN users u ON u.id = m.user_id
     WHERE m.is_draft = 1 AND m.scheduled_at IS NOT NULL AND m.scheduled_at <= ? AND m.folder_id = (SELECT id FROM folders WHERE user_id = m.user_id AND type = 'drafts')
       AND m.send_status = ''`,
    now()
  );
}

export function listScheduledMessages(userId) {
  return q.all(
    `SELECT ${listColumns}, m.bcc_addrs,
       (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id AND a.is_inline = 0) AS att_count
     FROM messages m
     WHERE m.user_id = ? AND m.is_draft = 1 AND m.scheduled_at IS NOT NULL
       AND m.folder_id = (SELECT id FROM folders WHERE user_id = m.user_id AND type = 'drafts')
     ORDER BY m.scheduled_at ASC, m.id DESC`,
    userId
  );
}
