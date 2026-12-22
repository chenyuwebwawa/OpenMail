// SMTP 服务：MX 收信(25) + Submission 发信(587, SASL 认证) + SMTPS(465 隐式 TLS)
import { SMTPServer } from 'smtp-server';
import bcrypt from 'bcryptjs';
import { parseMessage, receiveData, releaseSpool } from './mail/spool.js';
import { persistAttachment } from './mail/storage.js';
import { db, q, now, audit } from './db.js';
import { config } from './config.js';
import { processInbound, resolveRcpt } from './mail/delivery.js';
import { storeMessage, quotaExceeded } from './mail/mailstore.js';
import { smtpMaxBytes } from './mail/limits.js';
import { getTLSContext } from './util/tlsutil.js';

// 简单连接级限流：每 IP 每分钟最多 30 封
const rateMap = new Map();
function rateLimited(ip) {
  const key = ip || 'unknown';
  const nowMs = Date.now();
  let rec = rateMap.get(key);
  if (!rec || nowMs - rec.start > 60000) {
    rec = { start: nowMs, count: 0 };
    rateMap.set(key, rec);
  }
  rec.count++;
  return rec.count > 30;
}

function tlsOpts() {
  const ctx = getTLSContext();
  return ctx ? { key: ctx.key, cert: ctx.cert } : {};
}

function addrStr(addressObject) {
  return (addressObject?.value || []).map(v => v.address || '').filter(Boolean).join(', ');
}

function smtpError(responseCode, message) {
  return Object.assign(new Error(message), { responseCode });
}

async function handleData(stream, session, callback) {
  const remoteIp = session.remoteAddress;
  const rcpts = session.envelope.rcptTo.map(r => r.address);
  const sender = session.envelope.mailFrom?.address || '';
  const isSubmission = session.isSubmission === true;
  const maxSize = smtpMaxBytes();
  let rawPath;
  try {
    const ids = rcpts.map(addr => resolveRcpt(addr)?.userId).filter(Boolean);
    if (isSubmission) ids.push(session.user.id);
    const quota = Math.min(maxSize, ...ids.map(id => q.get('SELECT quota_bytes - used_bytes AS available FROM users WHERE id = ?', id).available));
    const data = await receiveData(stream, maxSize, quota, isSubmission);
    rawPath = data.rawPath;
    if (isSubmission) {
      const user = session.user;
      const parsed = await parseMessage(data.raw, rawPath);
      const rawEml = data.raw?.toString('utf8') || '';
      const meta = {
        fromName: user.display_name || '', fromAddr: user.address,
        toAddrs: addrStr(parsed.to), ccAddrs: addrStr(parsed.cc), bccAddrs: addrStr(parsed.bcc),
        replyTo: addrStr(parsed.replyTo), subject: parsed.subject || '(无主题)',
        messageId: parsed.messageId || '', inReplyTo: parsed.inReplyTo || '',
        references: parsed.references || '', bodyText: parsed.text || '',
        bodyHtml: typeof parsed.html === 'string' ? parsed.html : '',
        date: parsed.date ? parsed.date.getTime() : now(), spamScore: 0,
        authResults: 'submission-auth', size: data.size,
      };
      const atts = [];
      for (const a of parsed.attachments) atts.push(await persistAttachment(user.id, a));
      const local = new Set(), external = new Set();
      for (const rcpt of rcpts) {
        const target = resolveRcpt(rcpt);
        if (target) local.add(target.userId);
        else external.add(rcpt);
      }
      db.exec('BEGIN');
      try {
        const sentFolder = q.get("SELECT id FROM folders WHERE user_id = ? AND type = 'sent'", user.id);
        const sentId = storeMessage(user.id, meta, atts, {
          isOutgoing: true, folderId: sentFolder.id, isRead: true, skipFilters: true,
          rawEml, rawPath, sendStatus: external.size ? 'queued' : 'sent',
        });
        for (const id of local) {
          storeMessage(id, { ...meta, bccAddrs: '' }, atts, { isOutgoing: true, folderType: 'inbox', rawEml, rawPath });
        }
        for (const rcpt of external) {
          q.run('INSERT INTO outbound_queue(message_id, sender, recipient, raw_eml, raw_path, next_attempt_at, created_at) VALUES(?,?,?,?,?,?,?)',
            sentId, user.address, rcpt, rawEml, rawPath || null, now(), now());
        }
        audit(user.id, user.address, 'mail.send_smtp', `submission to=[${rcpts.join(',')}] subject="${meta.subject}"`);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        if (err.code === 'QUOTA') throw smtpError(452, '4.2.2 Mailbox full');
        throw err;
      }
      callback();
    } else {
      // MX 收信
      const { results } = await processInbound({ sender, rcptTo: rcpts, ...data, remoteIp, helo: session.clientHostname });
      const failed = results.filter(r => !r.ok);
      if (failed.length) {
        console.error(`[smtp] 入站投递失败 from=${sender}: ${JSON.stringify(failed).slice(0, 300)}`);
        const allRejected = results.every(r => !r.ok);
        if (allRejected) {
          if (failed.every(r => r.reason === 'mailbox full')) return callback(smtpError(452, '4.2.2 Mailbox full'));
          return callback(smtpError(451, '4.3.0 Temporary delivery failure'));
        }
      }
      const delivered = results.filter(r => r.ok);
      if (delivered.length) console.log(`[smtp] 已收下 from=${sender} to=[${delivered.map(r => r.rcpt).join(',')}] score=${delivered[0].score?.toFixed(1) ?? '?'}`);
      callback();
    }
  } catch (err) {
    console.error(`[smtp] ${err.responseCode || 451} from=${remoteIp} size=${stream.byteLength}B limit=${maxSize}B`, err.message);
    callback(err.responseCode ? err : smtpError(451, '4.3.0 Temporary storage or processing error'));
  } finally {
    await releaseSpool(rawPath).catch(e => console.error('[smtp] spool cleanup:', e.message));
  }
}

export function startSMTPServers(host) {
  const tls = tlsOpts();

  // ---- 端口 25：MX 服务器间投递 ----
  const mx = new SMTPServer({
    ...tls,
    banner: `${config.siteName} ESMTP ready`,
    authOptional: true,
    socketTimeout: 30 * 60_000,
    disabledCommands: ['AUTH'],
    get size() { return smtpMaxBytes(); },
    onConnect(session, cb) {
      console.log(`[smtp] 收信连入 from ${session.remoteAddress}`);
      cb();
    },
    onRcptTo(address, session, cb) {
      if (rateLimited(session.remoteAddress)) return cb(new Error('发送频率超限，请稍后再试'));
      const target = resolveRcpt(address.address);
      if (!target) {
        console.log(`[smtp] 拒收（收件人不存在）${address.address} from ${session.remoteAddress}`);
        return cb(new Error(`<${address.address}> 收件人不存在`));
      }
      const declaredSize = Number(session.envelope.mailFrom?.args?.SIZE) || 0;
      if (quotaExceeded(target.userId, declaredSize || 1)) {
        console.warn(`[smtp] 452 邮箱配额不足 user=${target.userId} size=${declaredSize}B`);
        return cb(smtpError(452, '4.2.2 Mailbox full'));
      }
      console.log(`[smtp] 收件人接受 ${address.address} from ${session.remoteAddress}`);
      cb();
    },
    onData(stream, session, cb) { handleData(stream, session, cb); },
    onMailFrom(address, session, cb) {
      console.log(`[smtp] MAIL FROM ${address.address} from ${session.remoteAddress}`);
      cb();
    },
  });

  // ---- 端口 587 / 465：Submission，必须认证 ----
  const submissionHandler = (isImplicitTls) => {
    const srv = new SMTPServer({
      ...tls,
      secure: isImplicitTls,
      socketTimeout: 30 * 60_000,
      banner: `${config.siteName} Submission ready`,
      get size() { return smtpMaxBytes(); },
      allowInsecureAuth: true, // 开发环境自签证书时允许明文认证；生产建议启用外部 TLS 后关闭
      onAuth(auth, session, cb) {
        const username = String(auth.username || '').toLowerCase().trim();
        const fullAddr = username.includes('@') ? username : `${username}@${config.primaryDomain}`;
        const user = q.get('SELECT * FROM users WHERE address = ? OR address = ?', fullAddr, username);
        if (!user || user.status === 'banned') return cb(new Error('认证失败：用户不存在或已禁用'));
        bcrypt.compare(String(auth.password || ''), user.password_hash).then(match => {
          if (!match) return cb(new Error('认证失败：密码错误'));
          cb(null, { user });
        });
      },
      onRcptTo(address, session, cb) {
        if (!session.user) return cb(new Error('需要认证'));
        if (rateLimited(session.remoteAddress)) return cb(new Error('发送频率超限，请稍后再试'));
        cb();
      },
      onData(stream, session, cb) {
        session.isSubmission = true;
        handleData(stream, session, cb);
      },
    });
    srv.on('error', (err) => console.error('[smtp] Submission 服务错误:', err.message));
    return srv;
  };

  const servers = [];
  mx.on('error', (err) => console.error('[smtp] MX 服务错误:', err.message));
  try {
    mx.listen(config.smtpPort, host, () => console.log(`[smtp] MX 收信端口 :${config.smtpPort} (生产 25) SIZE=${smtpMaxBytes()}`));
    servers.push(mx);
  } catch (e) { console.error('[smtp] MX 端口监听失败:', e.message); }

  try {
    const sub = submissionHandler(false);
    sub.on('error', (err) => console.error('[smtp] Submission 服务错误:', err.message));
    sub.listen(config.submissionPort, host, () => console.log(`[smtp] Submission 端口 :${config.submissionPort} (生产 587, SASL)`));
    servers.push(sub);
  } catch (e) { console.error('[smtp] Submission 监听失败:', e.message); }

  if (tls.cert) {
    try {
      const smtps = submissionHandler(true);
      smtps.on('error', (err) => console.error('[smtp] SMTPS 服务错误:', err.message));
      smtps.listen(config.smtpsPort, host, () => console.log(`[smtp] SMTPS 端口 :${config.smtpsPort} (生产 465, 隐式 TLS)`));
      servers.push(smtps);
    } catch (e) { console.error('[smtp] SMTPS 监听失败:', e.message); }
  }
  return servers;
}
