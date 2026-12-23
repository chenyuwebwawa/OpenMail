// 收信投递引擎：解析 → SPF/DKIM/DMARC 认证 → 反垃圾评分 → 路由（用户/别名/Catch-all）→ 入库
import fs from 'node:fs';
import { parseMessage } from './spool.js';
import { persistAttachment } from './storage.js';
import { authenticate } from 'mailauth';
import { scoreMail } from './antispam.js';
import { evaluateAiSpam, isAiAntispamActive } from './ai-antispam.js';
import { getGlobalAiConfig } from './ai-service.js';
import { extractSubscriptionMeta } from './subscriptions.js';
import { q, now, audit } from '../db.js';
import { config } from '../config.js';
import {
  storeMessage, quotaExceeded,
} from './mailstore.js';

export function isLocalDomain(domain) {
  return !!q.get('SELECT id FROM domains WHERE name = ?', domain.toLowerCase());
}

// RCPT 阶段：判断收件地址是否可投递（真实邮箱 / 别名 / Catch-all）
export function resolveRcpt(address) {
  const addr = String(address).toLowerCase().trim();
  const direct = q.get("SELECT id, address FROM users WHERE address = ? AND status = 'active'", addr);
  if (direct) return { kind: 'user', userId: direct.id, address: direct.address };
  const alias = q.get('SELECT * FROM aliases WHERE source = ? AND enabled = 1', addr);
  if (alias) {
    const dest = q.get("SELECT id, address FROM users WHERE address = ? AND status = 'active'", alias.destination);
    if (dest) return { kind: 'alias', userId: dest.id, address: dest.address, via: alias.source };
  }
  const domain = addr.split('@')[1];
  if (domain) {
    const d = q.get('SELECT * FROM domains WHERE name = ?', domain.toLowerCase());
    if (d && d.catch_all_mailbox) {
      const dest = q.get("SELECT id, address FROM users WHERE address = ? AND status = 'active'", d.catch_all_mailbox);
      if (dest) return { kind: 'catch_all', userId: dest.id, address: dest.address, via: d.catch_all_mailbox };
    }
  }
  return null;
}

function metaFromParsed(parsed, { sender, helo, scoreObj, authStr, size }) {
  const addrOf = (p) => (p?.value || []).map(v => v.address || '').filter(Boolean).join(', ');
  const fromAddr = parsed.from?.value?.[0]?.address || sender || '';
  const sub = extractSubscriptionMeta(parsed, fromAddr);
  return {
    fromName: parsed.from?.value?.[0]?.name || '',
    fromAddr,
    toAddrs: addrOf(parsed.to),
    ccAddrs: addrOf(parsed.cc),
    bccAddrs: addrOf(parsed.bcc),
    replyTo: addrOf(parsed.replyTo),
    subject: parsed.subject || '(无主题)',
    messageId: parsed.messageId || '',
    inReplyTo: parsed.inReplyTo || '',
    references: [].concat(parsed.references || []).join(' '),
    bodyText: parsed.text || '',
    bodyHtml: typeof parsed.html === 'string' ? parsed.html : '',
    date: parsed.date ? parsed.date.getTime() : now(),
    spamScore: scoreObj?.score ?? 0,
    authResults: authStr,
    dmarcFailed: scoreObj.dmarcFailed,
    spamDetails: scoreObj.reasons,
    size: size || 0,
    listUnsubscribe: sub.listUnsubscribe,
    listUnsubscribePost: sub.listUnsubscribePost,
    listId: sub.listId,
    isSubscription: sub.isSubscription,
  };
}

function shouldRunAiAntispam(meta, validTargets) {
  if (!validTargets.length || !isAiAntispamActive()) return false;
  const addr = String(meta.fromAddr || '').trim().toLowerCase();
  const domain = addr.slice(addr.lastIndexOf('@') + 1);
  // 命中全局黑名单的发件人已确定拦截，无需再消耗 AI 调用
  const globalBlocked = q.get('SELECT id FROM blacklist WHERE user_id IS NULL AND pattern IN (?, ?, ?)', addr, domain, '@' + domain);
  if (globalBlocked) return false;

  const cfg = getGlobalAiConfig();
  const uniqueUserIds = [...new Set(validTargets.map(t => t.userId))];
  for (const uid of uniqueUserIds) {
    const u = q.get('SELECT ai_spam_enabled FROM users WHERE id = ?', uid);
    if (!u || u.ai_spam_enabled === 0) continue;
    if (cfg.antispamSkipTrusted && !meta.dmarcFailed) {
      const trusted = q.get('SELECT id FROM trusted_senders WHERE user_id = ? AND pattern IN (?, ?)', uid, addr, domain);
      if (trusted) continue;
    }
    return true;
  }
  return false;
}

/**
 * 处理一封入站邮件（SMTP MX）
 * @returns {Array} 每个收件人的投递结果
 */
export async function processInbound({ sender, rcptTo, raw, rawPath, size = Buffer.byteLength(raw), remoteIp = '', helo = '' }) {
  const parsed = await parseMessage(raw, rawPath);
  let auth = null;
  try {
    auth = await authenticate(rawPath ? fs.createReadStream(rawPath) : raw, { ip: remoteIp, helo: helo || remoteIp, sender });
  } catch (err) {
    console.warn('[smtp] 邮件认证未完成:', err.message);
  }

  const scoreObj = scoreMail(parsed, auth, helo);
  const authStr = scoreObj.authResults;
  const meta = metaFromParsed(parsed, { sender, helo, scoreObj, authStr, size });

  const results = [];
  const recipients = rcptTo.map(rcpt => ({ rcpt, target: resolveRcpt(rcpt) }));
  // SMTP 的 DATA 只有一个响应。任意邮箱已满时整笔暂退，避免部分收件人静默丢信。
  if (recipients.some(({ target }) => target && quotaExceeded(target.userId, size))) {
    return { results: rcptTo.map(rcpt => ({ rcpt, ok: false, reason: 'mailbox full' })), meta, parsed, auth };
  }
  const validTargets = recipients.filter(r => r.target).map(r => r.target);
  if (shouldRunAiAntispam(meta, validTargets)) {
    const aiSpam = await evaluateAiSpam({
      ...meta,
      ruleScore: scoreObj.score,
      ruleReasons: scoreObj.reasons,
    });
    if (aiSpam) {
      meta.aiSpam = aiSpam;
      meta.aiSpamInfo = JSON.stringify(aiSpam);
      if (aiSpam.verdict === 'phishing' || aiSpam.verdict === 'spam' || aiSpam.scoreDelta > 0) {
        audit(null, meta.fromAddr, 'ai.antispam',
          `verdict=${aiSpam.verdict} conf=${aiSpam.confidence} delta=${aiSpam.scoreDelta >= 0 ? '+' : ''}${aiSpam.scoreDelta} reason="${aiSpam.reason}" subject="${meta.subject}"`, remoteIp);
      }
    }
  }
  const storedAtts = [];
  const first = recipients.find(r => r.target)?.target;
  if (first) {
    for (const a of parsed.attachments) storedAtts.push(await persistAttachment(first.userId, a));
  }
  // 远程写入期间其他投递可能已消耗配额，在写入首位收件人前再次校验。
  if (recipients.some(({ target }) => target && quotaExceeded(target.userId, size))) {
    return { results: rcptTo.map(rcpt => ({ rcpt, ok: false, reason: 'mailbox full' })), meta, parsed, auth };
  }
  const saved = new Map();
  for (const { rcpt, target } of recipients) {
    if (!target) {
      results.push({ rcpt, ok: false, reason: 'unknown recipient' });
      continue;
    }
    try {
      const msgId = saved.get(target.userId) ?? storeMessage(target.userId, meta, storedAtts, { rawEml: raw?.toString('utf8'), rawPath });
      saved.set(target.userId, msgId);
      results.push({ rcpt, ok: true, userId: target.userId, messageId: msgId, kind: target.kind, score: meta.spamScore });
      audit(target.userId, target.address, 'mail.deliver',
        `from=${meta.fromAddr} subject="${meta.subject}" score=${meta.spamScore.toFixed(1)} size=${size}B auth=[${authStr}]`, remoteIp);
    } catch (err) {
      results.push({ rcpt, ok: false, reason: err.code === 'QUOTA' ? 'mailbox full' : err.message });
    }
  }
  return { results, meta, parsed, auth };
}

// 系统通知邮件（投递失败回执等）
export function deliverSystemMail(toAddress, subject, text) {
  const target = resolveRcpt(toAddress);
  if (!target) return null;
  return storeMessage(target.userId, {
    fromName: config.siteName + ' 系统',
    fromAddr: 'postmaster@' + config.primaryDomain,
    toAddrs: toAddress,
    subject,
    bodyText: text,
    bodyHtml: `<pre style="font-family:inherit;white-space:pre-wrap">${text.replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</pre>`,
    messageId: `<sys-${Date.now()}-${Math.random().toString(36).slice(2)}@${config.primaryDomain}>`,
    date: now(),
    spamScore: 0,
    authResults: 'internal',
    size: text.length,
  }, [], { isOutgoing: true, skipFilters: true, noThread: true });
}
