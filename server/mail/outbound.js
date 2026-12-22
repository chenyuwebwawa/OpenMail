// 发信引擎：构建 MIME → DKIM 签名 → 站内投递 + 站外队列（中继/直投 MX）
import nodemailer from 'nodemailer';
import { db, q, now, audit } from '../db.js';
import { config } from '../config.js';
import { storeMessage, getFolderByType, quotaExceeded } from './mailstore.js';
import { resolveRcpt } from './delivery.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { attachmentStream } from './storage.js';
import { receiveData, releaseSpool } from './spool.js';

// DKIM 和 MIME 以流处理，避免大附件在内存中重复展开。
const composer = nodemailer.createTransport({ streamTransport: true, newline: 'windows' });

async function* attachmentBytes(file) {
  yield* await attachmentStream(file);
}

function dkimOptions(domain) {
  const d = q.get('SELECT * FROM domains WHERE name = ?', domain.toLowerCase());
  if (d && d.dkim_private_key) {
    return { domainName: d.name, keySelector: d.dkim_selector || config.dkimSelector, privateKey: d.dkim_private_key };
  }
  return null;
}

export function splitAddresses(input) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : String(input).split(/[,;]+/);
  return arr.map(s => s.trim()).filter(Boolean);
}

function extractAddress(s) {
  const m = String(s).match(/<([^>]+)>/);
  return (m ? m[1] : s).trim().toLowerCase();
}

/**
 * 用户发信主入口
 * @param {object} user 发件用户行
 * @param {object} data {to, cc, bcc, subject, html, text, inReplyTo, references, scheduledAt}
 * @param {Array} attachments [{filename, path|content, contentType, cid}]
 * @param {number|null} draftId 草稿 id（发送后删除）
 */
export async function sendMessage(user, data, attachments = [], draftId = null) {
  const to = splitAddresses(data.to);
  const cc = splitAddresses(data.cc);
  const bcc = splitAddresses(data.bcc);
  const all = [...new Set([...to, ...cc, ...bcc].map(extractAddress).filter(Boolean))];
  if (!all.length) throw new Error('请至少填写一个收件人');
  if (all.length > 50) throw new Error('收件人数量过多（上限 50）');

  const senderDomain = user.address.split('@')[1];
  const messageId = `<${Date.now()}.${crypto.randomBytes(8).toString('hex')}@${senderDomain}>`;

  // 读取附件内容
  const mimeAtts = [];
  for (const a of attachments) {
    const content = a.content ?? Readable.from(attachmentBytes(a.path));
    mimeAtts.push({
      filename: a.filename || 'attachment',
      content,
      contentType: a.contentType || 'application/octet-stream',
      cid: a.cid || undefined,
    });
  }

  const mailOptions = {
    from: { name: user.display_name || user.address.split('@')[0], address: user.address },
    // streamTransport 会保留 Bcc 标头，密送地址只放入投递信封和本人已发送副本。
    to, cc: cc.length ? cc : undefined,
    envelope: { from: user.address, to: all },
    subject: data.subject || '(无主题)',
    text: data.text || '',
    html: data.html || undefined,
    messageId,
    inReplyTo: data.inReplyTo || undefined,
    references: data.references || data.inReplyTo || undefined,
    date: new Date(),
    attachments: mimeAtts.length ? mimeAtts : undefined,
  };

  const dkim = dkimOptions(senderDomain);
  if (dkim) mailOptions.dkim = { ...dkim, cacheDir: config.filesDir, cacheTreshold: 1024 * 1024 };
  const info = await composer.sendMail(mailOptions);
  const remaining = q.get('SELECT quota_bytes - used_bytes AS available FROM users WHERE id = ?', user.id).available;
  const { raw, rawPath, size } = await receiveData(info.message, Number.MAX_SAFE_INTEGER, remaining, false);
  const rawStr = raw?.toString('utf8') || '';
  let writing = false;
  try {
    const meta = {
      fromName: user.display_name || '', fromAddr: user.address,
      toAddrs: to.join(', '), ccAddrs: cc.join(', '), bccAddrs: bcc.join(', '),
      replyTo: '', subject: mailOptions.subject, messageId,
      inReplyTo: data.inReplyTo || '', references: data.references || '',
      bodyText: data.text || '', bodyHtml: data.html || '',
      date: Date.now(), spamScore: 0, authResults: 'outgoing', size,
    };
    const storedAtts = attachments.map(a => ({
      filename: a.filename || 'attachment',
      contentType: a.contentType || 'application/octet-stream',
      size: a.size ?? a.content?.length ?? (a.path ? fs.statSync(a.path).size : 0),
      path: a.path,
      contentId: a.cid || '',
    }));

    // ---- 站内投递 ----
    const internalTargets = [];
    const external = [];
    for (const addr of all) {
      const clean = extractAddress(addr);
      const target = resolveRcpt(clean);
      if (target) {
        if (!internalTargets.some(r => r.target.userId === target.userId)) internalTargets.push({ addr: clean, target });
      }
      else external.push(clean);
    }

    let sentCopyId = null;
    let status = 'sent';
    let error = '';
    const delivered = [];

    // 生成 MIME 可能较慢，落库前重新确认草稿和发件人配额。给自己发信需要两份空间。
    if (draftId && !q.get('SELECT id FROM messages WHERE id=? AND user_id=? AND is_draft=1', draftId, user.id)) {
      throw new Error('草稿已发送或删除');
    }
    const copies = internalTargets.some(r => r.target.userId === user.id) ? 2 : 1;
    if (quotaExceeded(user.id, size * copies)) throw new Error('发件人邮箱容量不足');
    db.exec('BEGIN');
    writing = true;
    for (const { target } of internalTargets) {
      try {
        const atts = storedAtts.map(a => ({ ...a, path: a.path }));
        storeMessage(target.userId, { ...meta, bccAddrs: '' }, atts, { isOutgoing: true, folderType: 'inbox', rawEml: rawStr, rawPath, skipFilters: false });
        delivered.push(target.address);
      } catch (e) {
        if (e.code !== 'QUOTA') throw e;
        error = `投递给 ${target.address} 失败: ${e.message}`;
        status = 'partial';
      }
    }

    if (error && !external.length && !delivered.length) throw new Error(error);
    if (external.length && status === 'sent') status = 'queued';

    // ---- 发件人"已发送"副本 ----
    const sentFolder = getFolderByType(user.id, 'sent');
    sentCopyId = storeMessage(user.id, meta, storedAtts, {
      isOutgoing: true, folderId: sentFolder.id, isRead: true, skipFilters: true,
      rawEml: rawStr, rawPath, sendStatus: status,
    });
    q.run('UPDATE messages SET send_error = ? WHERE id = ?', error, sentCopyId);
    for (const rcpt of external) {
      q.run(
        'INSERT INTO outbound_queue(message_id, sender, recipient, raw_eml, raw_path, next_attempt_at, created_at) VALUES(?,?,?,?,?,?,?)',
        sentCopyId, user.address, rcpt, rawStr, rawPath || null, now(), now()
      );
    }

    // ---- 清理草稿 ----
    if (draftId) {
      const draft = q.get('SELECT id FROM messages WHERE id = ? AND user_id = ? AND is_draft = 1', draftId, user.id);
      if (draft) {
        q.run('DELETE FROM attachments WHERE message_id = ?', draftId);
        q.run('DELETE FROM messages WHERE id = ?', draftId);
      }
    }

    audit(user.id, user.address, 'mail.send',
      `to=[${to.join(',')}] cc=[${cc.join(',')}] bcc=[${bcc.length}个] subject="${mailOptions.subject}" external=${external.length}`);

    db.exec('COMMIT');
    writing = false;
    return { messageId, sentId: sentCopyId, status, error, internal: delivered, external };
  } finally {
    if (writing) db.exec('ROLLBACK');
    await releaseSpool(rawPath);
  }
}

// 更新已发送邮件的外发状态（由队列任务调用）
export function updateSentStatus(sentId, status, errText = '') {
  if (!sentId) return;
  if (status === 'sent' && q.get("SELECT 1 FROM outbound_queue WHERE message_id=? AND status <> 'sent' LIMIT 1", sentId)) return;
  if (status === 'sent' && q.get("SELECT 1 FROM messages WHERE id=? AND send_status='partial'", sentId)) return;
  q.run('UPDATE messages SET send_status = ?, send_error = ? WHERE id = ?', status, errText, sentId);
}
