// 邮箱订阅管理引擎：RFC 2369 List-Unsubscribe / RFC 8058 One-Click / 启发式订阅识别与退订
import dns from 'node:dns';
import net from 'node:net';
import { q, now, audit } from '../db.js';
import { getFolderByType, trashMessages } from './mailstore.js';
import { normalizePattern, setSenderRule } from './antispam.js';
import { sendMessage } from './outbound.js';

const BULK_LOCAL_RE = /^(?:no-?reply|noreply[-_.]|newsletter|news|digest|updates?|notifications?|mailer|marketing|promo(?:tions)?|campaign|weekly|daily|alerts?|announcements?|subscriptions?|bounce|hello|team|info|updates?[-_.]|googleone|googleplay|adsense)/i;
const SUB_DOMAIN_RE = /^(?:mail|email|news|newsletter|m|em|e|mg|mkt|notify|notifications|updates)\./i;
const UNSUB_CUE_RE = /(?:unsubscribe|opt[\s-]?out|manage\s+(?:your\s+)?(?:subscriptions?|preferences)|email\s+preferences|退订|取消订阅|退訂|取消訂閱|不再接收此类邮件|不想再收到)/i;
const UNSUB_LINK_RE = /<a\b[^>]*href=["'](https?:\/\/[^"'\s<>]+)["'][^>]*>([\s\S]*?)<\/a>/gi;

function headerText(headers, key) {
  if (!headers) return '';
  let val = typeof headers.get === 'function' ? headers.get(key) : headers[key];
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) return val.map(v => (typeof v === 'string' ? v : v?.text || v?.value || '')).filter(Boolean).join(', ').trim();
  if (typeof val === 'object') {
    if (typeof val.text === 'string' && val.text.trim()) return val.text.trim();
    if (typeof val.value === 'string' && val.value.trim()) return val.value.trim();
    // mailparser parses list-unsubscribe into structured object { unsubscribe: { url, mail } }
    if (val.url || val.mail) {
      return [val.url ? `<${val.url}>` : '', val.mail ? `<mailto:${val.mail}>` : ''].filter(Boolean).join(', ');
    }
    try {
      const parts = [];
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        for (const v of Object.values(o)) {
          if (typeof v === 'string' && /^(https?:\/\/|mailto:)/i.test(v)) parts.push(`<${v}>`);
          else if (typeof v === 'object') walk(v);
        }
      };
      walk(val);
      if (parts.length) return [...new Set(parts)].join(', ');
    } catch {}
  }
  return '';
}

function extractRawHeader(rawEml, name) {
  if (!rawEml || typeof rawEml !== 'string') return '';
  const sep = rawEml.search(/\r?\n\r?\n/);
  const head = sep >= 0 ? rawEml.slice(0, sep) : rawEml.slice(0, 16384);
  const re = new RegExp(`^${name}:[ \\t]*([\\s\\S]*?)(?=\\r?\\n[^ \\t]|$)`, 'im');
  const m = head.match(re);
  return m ? m[1].replace(/\r?\n[ \t]+/g, ' ').trim() : '';
}

export function extractSubscriptionMeta(parsed, fromAddr = '') {
  const headers = parsed?.headers;
  const listUnsubscribe = headerText(headers, 'list-unsubscribe').slice(0, 1500);
  const listUnsubscribePost = headerText(headers, 'list-unsubscribe-post').slice(0, 200);
  const listId = headerText(headers, 'list-id').slice(0, 300);
  const precedence = headerText(headers, 'precedence').toLowerCase();
  const autoSubmitted = headerText(headers, 'auto-submitted').toLowerCase();
  const bodyHtml = typeof parsed?.html === 'string' ? parsed.html : '';
  const bodyText = parsed?.text || '';

  const isSubscription = detectSubscriptionSignal({
    fromAddr: fromAddr || parsed?.from?.value?.[0]?.address || '',
    listUnsubscribe,
    listId,
    precedence,
    autoSubmitted,
    bodyHtml,
    bodyText,
  }) ? 1 : 0;

  return { listUnsubscribe, listUnsubscribePost, listId, isSubscription };
}

export function detectSubscriptionSignal({ fromAddr = '', listUnsubscribe = '', listId = '', precedence = '', autoSubmitted = '', bodyHtml = '', bodyText = '', rawEml = '' }) {
  if (listUnsubscribe || listId) return true;
  if (/^(bulk|list)$/i.test(precedence)) return true;
  if (rawEml && /^list-unsubscribe:/im.test(rawEml.slice(0, 12000))) return true;
  if (rawEml && /^list-id:/im.test(rawEml.slice(0, 12000))) return true;
  if (rawEml && /^precedence:\s*(bulk|list)/im.test(rawEml.slice(0, 12000))) return true;

  const addr = String(fromAddr || '').trim().toLowerCase();
  const [local = '', domain = ''] = addr.split('@');
  const sample = (String(bodyText || '').slice(0, 20000) + '\n' + String(bodyHtml || '').slice(-15000));
  const hasCue = UNSUB_CUE_RE.test(sample);
  if (hasCue && (BULK_LOCAL_RE.test(local) || SUB_DOMAIN_RE.test(domain) || autoSubmitted === 'auto-generated')) return true;
  if (findUnsubscribeLinkInHtml(bodyHtml)) return true;
  return false;
}

export function findUnsubscribeLinkInHtml(html) {
  if (!html || typeof html !== 'string') return '';
  const tail = html.length > 40000 ? html.slice(0, 8000) + '\n' + html.slice(-32000) : html;
  UNSUB_LINK_RE.lastIndex = 0;
  let m;
  while ((m = UNSUB_LINK_RE.exec(tail)) !== null) {
    const href = m[1].replace(/&amp;/g, '&');
    const label = m[2].replace(/<[^>]+>/g, ' ').trim();
    if (/(?:unsubscribe|opt[-_]?out|email[-_]?pref|manage[-_]?sub)/i.test(href) || UNSUB_CUE_RE.test(label)) {
      return href;
    }
  }
  return '';
}

export function parseUnsubscribeTargets({ listUnsubscribe = '', listUnsubscribePost = '', bodyHtml = '', rawEml = '' } = {}) {
  const hdr = listUnsubscribe || extractRawHeader(rawEml, 'List-Unsubscribe');
  const postHdr = listUnsubscribePost || extractRawHeader(rawEml, 'List-Unsubscribe-Post');
  let httpUrl = '';
  let mailto = '';

  if (hdr) {
    const bracketed = [...hdr.matchAll(/<([^>]+)>/g)].map(m => m[1].trim());
    const candidates = bracketed.length ? bracketed : hdr.split(',').map(s => s.trim());
    for (const c of candidates) {
      if (!httpUrl && /^https?:\/\//i.test(c)) httpUrl = c;
      else if (!mailto && /^mailto:/i.test(c)) mailto = c;
    }
  }

  let source = (httpUrl || mailto) ? 'header' : 'none';
  if (!httpUrl) {
    const htmlLink = findUnsubscribeLinkInHtml(bodyHtml);
    if (htmlLink) {
      httpUrl = htmlLink;
      if (source === 'none') source = 'body';
    }
  }

  const oneClick = Boolean(httpUrl && /list-unsubscribe\s*=\s*one-click/i.test(postHdr));
  return { httpUrl, mailto, oneClick, source };
}

function prettySenderName(fromName, fromAddr) {
  const clean = String(fromName || '').replace(/^["']+|["']+$/g, '').trim();
  if (clean && clean.toLowerCase() !== fromAddr.toLowerCase()) return clean;
  const [local = '', domain = ''] = String(fromAddr || '').split('@');
  const baseDomain = domain.split('.').filter(p => !['mail', 'email', 'm', 'em', 'e', 'news', 'notify', 'www', 'com', 'org', 'net', 'io', 'co', 'cn', 'ai', 'app', 'top'].includes(p.toLowerCase()))[0];
  if (baseDomain) return baseDomain.charAt(0).toUpperCase() + baseDomain.slice(1);
  return local || fromAddr;
}

export function listUserSubscriptions(userId, { q: search = '', filter = 'active', sort = 'count' } = {}) {
  const user = q.get('SELECT address FROM users WHERE id = ?', userId);
  const selfAddr = String(user?.address || '').toLowerCase();
  const ninetyDaysAgo = now() - 90 * 86400_000;

  const unsubRows = q.all('SELECT * FROM unsubscribed_senders WHERE user_id = ? ORDER BY unsubscribed_at DESC', userId);
  const unsubMap = new Map(unsubRows.map(r => [r.sender_addr.toLowerCase(), r]));

  const rows = q.all(
    `SELECT m.id, m.from_name, m.from_addr, m.subject, m.delivered_at, m.is_read,
            m.list_unsubscribe, m.list_unsubscribe_post, m.list_id, m.is_subscription,
            m.body_text, m.body_html, m.raw_eml, f.type AS folder_type
     FROM messages m
     JOIN folders f ON f.id = m.folder_id
     WHERE m.user_id = ? AND m.is_draft = 0 AND f.type NOT IN ('sent', 'drafts', 'trash')
       AND m.from_addr != ''
     ORDER BY m.delivered_at DESC
     LIMIT 2500`,
    userId
  );

  const groups = new Map();
  for (const m of rows) {
    const addr = String(m.from_addr || '').trim().toLowerCase();
    if (!addr || !addr.includes('@') || addr === selfAddr) continue;

    let g = groups.get(addr);
    if (!g) {
      g = {
        senderAddr: addr,
        senderName: '',
        totalCount: 0,
        recentCount: 0,
        unreadCount: 0,
        latestAt: m.delivered_at,
        latestSubject: m.subject || '',
        latestMessageId: m.id,
        listId: '',
        isSub: false,
        unsubscribe: { httpUrl: '', mailto: '', oneClick: false, source: 'none' },
      };
      groups.set(addr, g);
    }

    if (!g.senderName && m.from_name && m.from_name.trim()) g.senderName = m.from_name.trim();
    if (!g.listId && m.list_id) g.listId = m.list_id;
    g.totalCount++;
    if (m.delivered_at >= ninetyDaysAgo) g.recentCount++;
    if (!m.is_read) g.unreadCount++;

    if (!g.isSub) {
      if (m.is_subscription || m.list_unsubscribe || m.list_id) {
        g.isSub = true;
      } else if (detectSubscriptionSignal({
        fromAddr: addr,
        listUnsubscribe: m.list_unsubscribe,
        listId: m.list_id,
        bodyHtml: m.body_html,
        bodyText: m.body_text,
        rawEml: m.raw_eml,
      })) {
        g.isSub = true;
      }
    }

    // Grab the strongest unsubscribe target available (prefer header one-click > header > body)
    if (!g.unsubscribe.oneClick) {
      const parsedTarget = parseUnsubscribeTargets({
        listUnsubscribe: m.list_unsubscribe,
        listUnsubscribePost: m.list_unsubscribe_post,
        bodyHtml: m.body_html,
        rawEml: m.raw_eml,
      });
      if (parsedTarget.oneClick || (parsedTarget.source === 'header' && g.unsubscribe.source !== 'header')
        || (parsedTarget.httpUrl && !g.unsubscribe.httpUrl)) {
        g.unsubscribe = parsedTarget;
      }
    }
  }

  // Also classify frequent automated/noreply senders (>= 2 emails) as subscriptions even without explicit header
  for (const g of groups.values()) {
    if (!g.isSub) {
      const [local = '', domain = ''] = g.senderAddr.split('@');
      if (g.totalCount >= 2 && (BULK_LOCAL_RE.test(local) || SUB_DOMAIN_RE.test(domain))) {
        g.isSub = true;
      }
    }
  }

  // Merge unsubscribed senders that no longer have non-trash emails
  for (const [addr, u] of unsubMap.entries()) {
    if (!groups.has(addr)) {
      groups.set(addr, {
        senderAddr: addr,
        senderName: u.sender_name || prettySenderName('', addr),
        totalCount: 0,
        recentCount: 0,
        unreadCount: 0,
        latestAt: u.unsubscribed_at,
        latestSubject: '',
        latestMessageId: null,
        listId: u.list_id || '',
        isSub: true,
        unsubscribe: { httpUrl: '', mailto: '', oneClick: false, source: 'none' },
      });
    } else {
      groups.get(addr).isSub = true;
    }
  }

  const term = String(search || '').trim().toLowerCase();
  let items = [];
  for (const g of groups.values()) {
    if (!g.isSub) continue;
    const unsub = unsubMap.get(g.senderAddr);
    const item = {
      senderAddr: g.senderAddr,
      senderName: prettySenderName(g.senderName, g.senderAddr),
      totalCount: g.totalCount,
      recentCount: g.recentCount,
      unreadCount: g.unreadCount,
      latestAt: g.latestAt,
      latestSubject: g.latestSubject,
      latestMessageId: g.latestMessageId,
      listId: g.listId,
      unsubscribe: g.unsubscribe,
      unsubscribed: !!unsub,
      unsubscribedAt: unsub?.unsubscribed_at || null,
      unsubscribeMethod: unsub?.method || '',
      actionTaken: unsub?.action_taken || '',
    };
    if (filter === 'active' && item.unsubscribed) continue;
    if (filter === 'unsubscribed' && !item.unsubscribed) continue;
    if (term && !item.senderAddr.includes(term) && !item.senderName.toLowerCase().includes(term) && !item.latestSubject.toLowerCase().includes(term)) continue;
    items.push(item);
  }

  if (sort === 'latest') {
    items.sort((a, b) => (b.latestAt || 0) - (a.latestAt || 0));
  } else if (sort === 'name') {
    items.sort((a, b) => a.senderName.localeCompare(b.senderName));
  } else {
    items.sort((a, b) => (b.recentCount - a.recentCount) || (b.totalCount - a.totalCount) || ((b.latestAt || 0) - (a.latestAt || 0)));
  }

  const allSubGroups = [...groups.values()].filter(g => g.isSub);
  const activeCount = allSubGroups.filter(g => !unsubMap.has(g.senderAddr)).length;
  const unsubscribedCount = allSubGroups.filter(g => unsubMap.has(g.senderAddr)).length;

  return { subscriptions: items, activeCount, unsubscribedCount, totalCount: allSubGroups.length };
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80:') || l.startsWith('::ffff:127.') || l.startsWith('::ffff:10.') || l.startsWith('::ffff:192.168.')) return true;
    return false;
  }
  return true;
}

async function safeOneClickPost(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { throw new Error('无效的退订链接'); }
  if (!['https:', 'http:'].includes(u.protocol)) throw new Error('不支持的退订协议');
  if (['localhost', '127.0.0.1', '::1'].includes(u.hostname.toLowerCase())) throw new Error('拒绝访问本地地址');
  const resolved = await dns.promises.lookup(u.hostname, { all: true });
  if (!resolved.length || resolved.some(r => isPrivateIp(r.address))) {
    throw new Error('退订链接指向受限内网地址，已阻止自动请求');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(u.toString(), {
      method: 'POST',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'OpenMail-Unsubscribe/1.0',
      },
      body: 'List-Unsubscribe=One-Click',
    });
    return res.status >= 200 && res.status < 400;
  } finally {
    clearTimeout(timer);
  }
}

function parseMailto(mailtoStr) {
  const raw = String(mailtoStr || '').replace(/^mailto:/i, '');
  const [addrPart, queryPart = ''] = raw.split('?');
  const to = decodeURIComponent(addrPart || '').trim();
  const qs = new URLSearchParams(queryPart);
  return {
    to,
    subject: qs.get('subject') || 'Unsubscribe',
    body: qs.get('body') || 'Please unsubscribe me from this mailing list.',
  };
}

export async function executeUnsubscribe(user, { senderAddr, senderName = '', blockFuture = true, futureAction = 'trash', deleteExisting = false } = {}) {
  const addr = normalizePattern(senderAddr);
  if (!addr || !addr.includes('@')) throw new Error('无效的发件人地址');

  // Lookup latest message from this sender for unsubscribe metadata
  const latest = q.get(
    `SELECT id, from_name, list_unsubscribe, list_unsubscribe_post, list_id, body_html, raw_eml
     FROM messages
     WHERE user_id = ? AND LOWER(from_addr) = ? AND is_draft = 0
     ORDER BY (CASE WHEN list_unsubscribe != '' THEN 0 ELSE 1 END), delivered_at DESC
     LIMIT 1`,
    user.id, addr
  );
  const target = latest ? parseUnsubscribeTargets({
    listUnsubscribe: latest.list_unsubscribe,
    listUnsubscribePost: latest.list_unsubscribe_post,
    bodyHtml: latest.body_html,
    rawEml: latest.raw_eml,
  }) : { httpUrl: '', mailto: '', oneClick: false, source: 'none' };

  let remoteAttempted = false;
  let remoteOk = false;
  let remoteMethod = '';
  let remoteError = '';
  let openUrl = '';

  if (target.oneClick && target.httpUrl) {
    remoteAttempted = true;
    remoteMethod = 'one_click';
    try {
      remoteOk = await safeOneClickPost(target.httpUrl);
      if (!remoteOk) openUrl = target.httpUrl;
    } catch (err) {
      remoteError = err.message;
      openUrl = target.httpUrl;
    }
  } else if (target.mailto) {
    remoteAttempted = true;
    remoteMethod = 'mailto';
    try {
      const m = parseMailto(target.mailto);
      if (m.to && m.to.includes('@')) {
        await sendMessage(user, { to: m.to, subject: m.subject, text: m.body });
        remoteOk = true;
      }
    } catch (err) {
      remoteError = err.message;
    }
    if (target.httpUrl) openUrl = target.httpUrl;
  } else if (target.httpUrl) {
    remoteMethod = 'http_link';
    openUrl = target.httpUrl;
  }

  let actionTaken = 'unsubscribe_only';
  if (blockFuture) {
    const filterName = `[Unsubscribe] ${addr}`;
    q.run('DELETE FROM filters WHERE user_id = ? AND name = ?', user.id, filterName);
    if (futureAction === 'junk') {
      setSenderRule(user.id, addr, false);
      actionTaken = 'junk_future';
    } else {
      const targetFolder = getFolderByType(user.id, futureAction === 'archive' ? 'archive' : 'trash');
      if (targetFolder) {
        q.run(
          'INSERT INTO filters(user_id, name, field, operator, value, action, folder_id, priority, enabled) VALUES(?,?,?,?,?,?,?,?,1)',
          user.id, filterName, 'from', 'equals', addr, 'move_to', targetFolder.id, 50
        );
        actionTaken = futureAction === 'archive' ? 'archive_future' : 'trash_future';
      }
    }
  }

  let movedCount = 0;
  if (deleteExisting) {
    const ids = q.all(
      `SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id
       WHERE m.user_id = ? AND LOWER(m.from_addr) = ? AND m.is_draft = 0 AND f.type NOT IN ('sent', 'drafts', 'trash')`,
      user.id, addr
    ).map(r => r.id);
    if (ids.length) {
      trashMessages(user.id, ids);
      movedCount = ids.length;
    }
  }

  const displayName = senderName || prettySenderName(latest?.from_name || '', addr);
  q.run(
    `INSERT INTO unsubscribed_senders(user_id, sender_addr, sender_name, list_id, method, action_taken, unsubscribed_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(user_id, sender_addr) DO UPDATE SET
       sender_name = excluded.sender_name,
       list_id = excluded.list_id,
       method = excluded.method,
       action_taken = excluded.action_taken,
       unsubscribed_at = excluded.unsubscribed_at`,
    user.id, addr, displayName, latest?.list_id || '', remoteMethod || 'local_filter', actionTaken, now()
  );

  audit(user.id, user.address, 'mail.unsubscribe',
    `sender=${addr} method=${remoteMethod || 'local'} remoteOk=${remoteOk} action=${actionTaken} moved=${movedCount}`);

  return {
    ok: true,
    senderAddr: addr,
    senderName: displayName,
    remoteAttempted,
    remoteOk,
    remoteMethod: remoteMethod || 'local_filter',
    remoteError,
    openUrl,
    actionTaken,
    movedCount,
  };
}

export function undoUnsubscribe(userId, senderAddr) {
  const addr = normalizePattern(senderAddr);
  if (!addr) throw new Error('无效的发件人地址');
  q.run('DELETE FROM unsubscribed_senders WHERE user_id = ? AND sender_addr = ?', userId, addr);
  q.run('DELETE FROM filters WHERE user_id = ? AND name = ?', userId, `[Unsubscribe] ${addr}`);
  q.run('DELETE FROM blacklist WHERE user_id = ? AND pattern = ?', userId, addr);
  return { ok: true, senderAddr: addr };
}
