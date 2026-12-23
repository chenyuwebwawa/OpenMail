import { q, now } from '../db.js';
import { config } from '../config.js';

const keywords = [
  'viagra', 'casino', 'lottery', 'winner', 'free money', 'bitcoin giveaway',
  '彩票', '中奖', '开票', '贷款', '刷单', '博彩', '裸聊', '代办毕业证',
];

export function scoreMail(parsed, auth, helo) {
  const spf = auth?.spf?.status?.result || 'none';
  const dkim = auth?.dkim?.results || [];
  const dmarc = auth?.dmarc?.status?.result || 'none';
  const signatures = dkim.map(r => {
    const result = r.status?.result || 'none';
    return r.signingDomain ? result + ' (' + r.signingDomain + ')' : result;
  }).join(' dkim=') || 'none';
  let score = 0;
  const reasons = [];
  function add(points, reason) {
    score += points;
    reasons.push(reason);
  }
  if (config.antispam.enabled) {
    if (spf === 'fail') add(3, 'SPF fail');
    else if (spf === 'softfail') add(1.5, 'SPF softfail');
    else if (spf === 'none') add(0.5, 'no SPF');
    if (!dkim.some(r => r.status?.result === 'pass')) add(1, 'no valid DKIM');
    if (dmarc === 'fail') add(2.5, 'DMARC fail');
    if (!parsed.messageId) add(0.5, 'missing Message-ID');
    const subject = parsed.subject || '';
    const text = (subject + ' ' + (parsed.text || '').slice(0, 100000)).normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '').toLowerCase();
    const hits = keywords.filter(k => text.includes(k)).length;
    if (hits) add(Math.min(hits * 1.5, 4.5), hits + ' spam keyword(s)');
    if (/https?:\/\//.test(text)) {
      if (hits >= 2) add(1, 'promotional link');
      if (/(?:立即验证|账户即将停用|账号即将冻结|verify your account|account will be suspended)/.test(text)
          && dmarc !== 'pass' && spf !== 'pass') add(2, 'unverified account warning with link');
    }
    if (subject.length > 10 && /[A-Z]{3}/.test(subject) && subject === subject.toUpperCase()) add(0.5, 'ALL-CAPS subject');
    if (/^\[?(?:\d+\.){3}\d+\]?$/.test(helo)) add(1, 'IP-like HELO');
  }
  return {
    score, reasons: reasons.join(', '), dmarcFailed: dmarc === 'fail',
    authResults: auth ? 'spf=' + spf + ' dkim=' + signatures + ' dmarc=' + dmarc : 'authentication unavailable',
  };
}

export function normalizePattern(value) {
  const pattern = String(value || '').trim().toLowerCase().replace(/^@/, '');
  if (pattern.length > 254 || !/^(?:[^\s<>,;@]+@)?[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u.test(pattern)) return '';
  return pattern;
}

// 同一规则只能在一个个人名单中，保留管理员设置。
export function setSenderRule(userId, pattern, trusted) {
  const table = trusted ? 'trusted_senders' : 'blacklist';
  const opposite = trusted ? 'blacklist' : 'trusted_senders';
  q.run('DELETE FROM ' + opposite + ' WHERE user_id = ? AND pattern = ?', userId, pattern);
  const existing = q.get('SELECT id FROM ' + table + ' WHERE user_id = ? AND pattern = ?', userId, pattern);
  if (existing) return existing.id;
  return q.run('INSERT INTO ' + table + '(user_id, pattern, created_at) VALUES(?,?,?)', userId, pattern, now()).lastInsertRowid;
}

export function spamThreshold(level) {
  const delta = level === 'strict' ? -1.5 : level === 'relaxed' ? 2 : 0;
  return Math.max(0, config.antispam.junkThreshold + delta);
}

// 只决定当前收件人的去向，不修改共用的邮件或认证分数。
export function evaluateRecipientSpam(userId, meta, filter) {
  const baseScore = Number(meta.spamScore ?? 0);
  const addr = String(meta.fromAddr || '').trim().toLowerCase();
  const domain = addr.slice(addr.lastIndexOf('@') + 1);
  const blocks = q.all('SELECT user_id, pattern FROM blacklist WHERE (user_id IS NULL OR user_id = ?) AND pattern IN (?, ?, ?)',
    userId, addr, domain, '@' + domain);
  if (blocks.some(b => b.user_id === null)) return { reason: 'global', effectiveScore: baseScore };
  if (filter.isJunk) return { reason: 'filter', effectiveScore: baseScore };
  const allowed = q.all('SELECT pattern FROM trusted_senders WHERE user_id = ? AND pattern IN (?, ?)', userId, addr, domain);
  if (blocks.some(b => b.pattern === addr)) return { reason: 'blocked', effectiveScore: baseScore };
  const trust = !meta.dmarcFailed && allowed.length > 0;
  if (blocks.length && !(trust && allowed.some(a => a.pattern === addr))) return { reason: 'blocked', effectiveScore: baseScore };
  if (trust || !config.antispam.enabled || meta.authResults === 'outgoing' || meta.authResults === 'submission-auth') {
    return { reason: '', effectiveScore: baseScore };
  }
  const userRow = q.get('SELECT spam_level, ai_spam_enabled FROM users WHERE id = ?', userId);
  const level = userRow?.spam_level || 'normal';
  const aiEnabled = userRow ? userRow.ai_spam_enabled !== 0 : true;
  const aiDelta = aiEnabled && meta.aiSpam && Number.isFinite(meta.aiSpam.scoreDelta) ? meta.aiSpam.scoreDelta : 0;
  const effectiveScore = Math.max(0, Number((baseScore + aiDelta).toFixed(2)));
  const threshold = spamThreshold(level);
  if (effectiveScore >= threshold) {
    const aiTriggered = aiDelta > 0 && (baseScore < threshold || meta.aiSpam?.verdict === 'phishing' || meta.aiSpam?.verdict === 'spam');
    return { reason: aiTriggered ? 'ai' : 'score', effectiveScore };
  }
  return { reason: '', effectiveScore };
}

export function junkReason(userId, meta, filter) {
  return evaluateRecipientSpam(userId, meta, filter).reason;
}
