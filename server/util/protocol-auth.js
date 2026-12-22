// 邮件协议与客户端服务认证：POP3 / IMAP / SMTP / Exchange / CardDAV 开关与客户端授权码校验
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { q, now } from '../db.js';
import { config } from '../config.js';

export const PROTOCOLS = ['pop3', 'imap', 'smtp', 'exchange', 'carddav'];
const KEY_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'; // 去掉易混淆字符 0/o/1/l/i

export function getServicePrefs(userId) {
  const row = q.get('SELECT * FROM user_service_prefs WHERE user_id = ?', userId);
  if (!row) {
    return {
      pop3Enabled: true,
      imapEnabled: true,
      smtpEnabled: true,
      exchangeEnabled: true,
      carddavEnabled: true,
      requireAppPassword: false,
    };
  }
  return {
    pop3Enabled: !!row.pop3_enabled,
    imapEnabled: !!row.imap_enabled,
    smtpEnabled: !!row.smtp_enabled,
    exchangeEnabled: !!row.exchange_enabled,
    carddavEnabled: !!row.carddav_enabled,
    requireAppPassword: !!row.require_app_password,
  };
}

export function saveServicePrefs(userId, patch = {}) {
  const cur = getServicePrefs(userId);
  const next = {
    pop3Enabled: patch.pop3Enabled !== undefined ? !!patch.pop3Enabled : cur.pop3Enabled,
    imapEnabled: patch.imapEnabled !== undefined ? !!patch.imapEnabled : cur.imapEnabled,
    smtpEnabled: patch.smtpEnabled !== undefined ? !!patch.smtpEnabled : cur.smtpEnabled,
    exchangeEnabled: patch.exchangeEnabled !== undefined ? !!patch.exchangeEnabled : cur.exchangeEnabled,
    carddavEnabled: patch.carddavEnabled !== undefined ? !!patch.carddavEnabled : cur.carddavEnabled,
    requireAppPassword: patch.requireAppPassword !== undefined ? !!patch.requireAppPassword : cur.requireAppPassword,
  };
  q.run(
    `INSERT INTO user_service_prefs(user_id, pop3_enabled, imap_enabled, smtp_enabled, exchange_enabled, carddav_enabled, require_app_password, updated_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET
       pop3_enabled = excluded.pop3_enabled,
       imap_enabled = excluded.imap_enabled,
       smtp_enabled = excluded.smtp_enabled,
       exchange_enabled = excluded.exchange_enabled,
       carddav_enabled = excluded.carddav_enabled,
       require_app_password = excluded.require_app_password,
       updated_at = excluded.updated_at`,
    userId,
    next.pop3Enabled ? 1 : 0,
    next.imapEnabled ? 1 : 0,
    next.smtpEnabled ? 1 : 0,
    next.exchangeEnabled ? 1 : 0,
    next.carddavEnabled ? 1 : 0,
    next.requireAppPassword ? 1 : 0,
    now()
  );
  return next;
}

export function normalizeScopes(input) {
  if (!input || input === 'all') return 'all';
  const raw = Array.isArray(input) ? input : String(input).split(',');
  const clean = [...new Set(raw.map(s => String(s).trim().toLowerCase()).filter(s => PROTOCOLS.includes(s)))];
  if (!clean.length || clean.length === PROTOCOLS.length) return 'all';
  return clean.join(',');
}

function generateKeyString() {
  const bytes = crypto.randomBytes(16);
  let chars = '';
  for (let i = 0; i < 16; i++) chars += KEY_ALPHABET[bytes[i] % KEY_ALPHABET.length];
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

function normalizeCandidate(secret) {
  return String(secret || '').trim().toLowerCase().replace(/[\s-]+/g, '');
}

export function createAppPassword(userId, { label, scopes } = {}) {
  const cleanLabel = String(label || '').trim().slice(0, 60);
  if (!cleanLabel) throw new Error('请输入密钥名称（如 iPhone / Thunderbird）');
  const count = q.get('SELECT COUNT(*) AS c FROM app_passwords WHERE user_id = ?', userId).c;
  if (count >= 30) throw new Error('最多同时创建 30 个客户端密钥，请先撤销不再使用的密钥');
  const cleanScopes = normalizeScopes(scopes);
  const key = generateKeyString();
  const normalized = normalizeCandidate(key);
  const hash = bcrypt.hashSync(normalized, config.bcryptRounds);
  const ts = now();
  const info = q.run(
    'INSERT INTO app_passwords(user_id, label, scopes, key_prefix, key_hash, created_at) VALUES(?,?,?,?,?,?)',
    userId, cleanLabel, cleanScopes, key.slice(0, 4), hash, ts
  );
  return {
    id: info.lastInsertRowid,
    label: cleanLabel,
    scopes: cleanScopes,
    keyPrefix: key.slice(0, 4),
    key,
    createdAt: ts,
  };
}

export function listAppPasswords(userId) {
  return q.all(
    'SELECT id, label, scopes, key_prefix, last_used_at, last_used_protocol, created_at FROM app_passwords WHERE user_id = ? ORDER BY id DESC',
    userId
  );
}

export function revokeAppPassword(userId, id) {
  const info = q.run('DELETE FROM app_passwords WHERE id = ? AND user_id = ?', Number(id), userId);
  return info.changes > 0;
}

function scopeAllows(scopes, protocol) {
  if (!protocol || !scopes || scopes === 'all') return true;
  return scopes.split(',').includes(protocol);
}

/**
 * 统一校验 POP3 / IMAP / SMTP / Exchange / CardDAV 登录凭据：
 * 1. 检查用户是否存在且未封禁；
 * 2. 检查该用户是否开启了对应协议服务；
 * 3. 优先匹配客户端授权码（支持带或不带连字符），匹配后记录最近使用时间与协议；
 * 4. 若用户开启了「仅允许客户端授权码登录」，拒绝主密码；否则回退校验账号主密码。
 */
export async function verifyProtocolAuth(username, password, protocol) {
  const uname = String(username || '').toLowerCase().trim();
  const secret = String(password || '');
  if (!uname || !secret) return { ok: false, reason: 'missing credentials' };

  const fullAddr = uname.includes('@') ? uname : `${uname}@${config.primaryDomain}`;
  const user = q.get('SELECT * FROM users WHERE address = ? OR address = ?', fullAddr, uname);
  if (!user || user.status === 'banned') return { ok: false, reason: 'invalid user' };

  const prefs = getServicePrefs(user.id);
  const enabledMap = {
    pop3: prefs.pop3Enabled,
    imap: prefs.imapEnabled,
    smtp: prefs.smtpEnabled,
    exchange: prefs.exchangeEnabled,
    carddav: prefs.carddavEnabled,
  };
  if (protocol && enabledMap[protocol] === false) {
    return { ok: false, reason: `${protocol.toUpperCase()} service disabled` };
  }

  const normalized = normalizeCandidate(secret);
  const keys = q.all('SELECT id, scopes, key_hash FROM app_passwords WHERE user_id = ?', user.id);
  for (const k of keys) {
    if (!scopeAllows(k.scopes, protocol)) continue;
    if (await bcrypt.compare(normalized, k.key_hash)) {
      q.run('UPDATE app_passwords SET last_used_at = ?, last_used_protocol = ? WHERE id = ?', now(), protocol || '', k.id);
      return { ok: true, user, via: 'app_password', keyId: k.id };
    }
  }

  if (prefs.requireAppPassword) {
    return { ok: false, reason: 'app password required' };
  }

  if (await bcrypt.compare(secret, user.password_hash)) {
    return { ok: true, user, via: 'password' };
  }
  return { ok: false, reason: 'invalid password' };
}

export function serverHost() {
  try {
    const h = new URL(config.baseUrl).hostname;
    if (h) return h;
  } catch {}
  return config.primaryDomain || 'localhost';
}
