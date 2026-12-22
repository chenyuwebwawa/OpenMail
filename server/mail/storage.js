import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { config } from '../config.js';
import { db, q, getSetting, setSetting, audit } from '../db.js';
import { saveAttachmentBuffer } from './mailstore.js';

const DAY_MS = 86400_000;
const MAX_RETENTION_DAYS = 36500;

const key = crypto.createHash('sha256').update('openmail-storage:' + config.secret).digest();
const remote = /^storage:(\d+):([a-f0-9-]{36})$/;
const local = { type: 'local', id: 0 };

function encrypt(profile) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(profile), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function profile(id = Number(getSetting('storage_id'))) {
  if (!id) return local;
  const row = q.get('SELECT encrypted FROM storage_profiles WHERE id = ?', id);
  if (!row) throw new Error('存储配置不存在');
  const data = Buffer.from(row.encrypted, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  const plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
  return { ...JSON.parse(plain.toString()), id };
}

export function currentStorage() {
  const { secret, ...rest } = profile();
  return { ...rest, hasSecret: !!secret };
}

export function storageConfig(body = {}) {
  const type = body.type;
  if (type === 'local') return local;
  if (!['oss', 's3', 'ftp', 'ftps'].includes(type)) throw new Error('不支持的存储类型');
  const ftp = type === 'ftp' || type === 'ftps';
  const endpoint = String(body.endpoint || '').trim();
  const user = String(body.user || '').trim();
  const bucket = ftp ? '' : String(body.bucket || '').trim();
  const prefix = String(body.prefix || '').trim().replace(/^\/+|\/+$/g, '');
  const region = ftp ? '' : String(body.region || '').trim();
  const port = ftp ? Number(body.port || 21) : 0;
  if (!endpoint || !user || /[\r\n\0]/.test(user + prefix + endpoint + region) || prefix.split('/').includes('..')) throw new Error('请检查地址、账号和目录');
  if (ftp) {
    if (!/^[\w.-]+$/.test(endpoint) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请输入 FTP 主机名和端口');
  } else {
    if (!/^https?:\/\/[\w.-]+(:\d+)?\/?$/.test(endpoint) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('请填写完整的 HTTP(S) Endpoint 和 Bucket');
    new URL(endpoint);
  }
  const next = { type, endpoint, user, bucket, prefix, port, region };
  const current = profile();
  const unchanged = Object.keys(next).every(k => next[k] === current[k]);
  const secret = String(body.secret || (unchanged ? current.secret : ''));
  if (!secret || /[\r\n\0]/.test(secret)) throw new Error('首次配置或更换存储位置时请填写密码或密钥');
  return { ...next, secret, id: unchanged ? current.id : 0 };
}

export function saveStorage(p) {
  let id = p.id;
  if (p.type !== 'local') {
    if (id) q.run('UPDATE storage_profiles SET encrypted = ? WHERE id = ?', encrypt(p), id);
    else id = q.run('INSERT INTO storage_profiles(encrypted) VALUES(?)', encrypt(p)).lastInsertRowid;
  }
  setSetting('storage_id', id);
}

// 密钥仅用于配置的目标，客户端只拿到经过邮箱权限校验的下载流。
async function transfer(p, action, name, source, size) {
  const object = [p.prefix, name].filter(Boolean).join('/');
  if (p.type === 'oss') {
    const { default: OSS } = await import('ali-oss');
    const client = new OSS({ endpoint: p.endpoint, bucket: p.bucket, accessKeyId: p.user,
      accessKeySecret: p.secret, secure: p.endpoint.startsWith('https:'), timeout: 120000 });
    if (action === 'get') return (await client.getStream(object)).stream;
    if (action === 'delete') return client.delete(object);
    if (size > 32 * 1024 * 1024) return client.multipartUpload(object, source, { parallel: 2, partSize: 8 * 1024 * 1024 });
    return client.put(object, source);
  }
  if (p.type === 's3') {
    const { Client } = await import('minio');
    const url = new URL(p.endpoint);
    const client = new Client({ endPoint: url.hostname, port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
      useSSL: url.protocol === 'https:', accessKey: p.user, secretKey: p.secret, region: p.region || undefined });
    if (action === 'get') return client.getObject(p.bucket, object);
    if (action === 'delete') return client.removeObject(p.bucket, object);
    if (typeof source === 'string') return client.fPutObject(p.bucket, object, source);
    return client.putObject(p.bucket, object, source, size);
  }
  const { Client } = await import('basic-ftp');
  const ftp = new Client(30000);
  let reading = false;
  try {
    await ftp.access({ host: p.endpoint, port: p.port, user: p.user, password: p.secret, secure: p.type === 'ftps' });
    if (p.prefix) await ftp.ensureDir(p.prefix);
    if (action === 'delete') return await ftp.remove(name);
    if (action === 'get') {
      const out = new PassThrough();
      reading = true;
      out.on('close', () => ftp.close());
      ftp.downloadTo(out, name).catch(err => out.destroy(err)).finally(() => ftp.close());
      return out;
    }
    return await ftp.uploadFrom(Buffer.isBuffer(source) ? Readable.from(source) : source, name);
  } finally { if (!reading) ftp.close(); }
}

export async function testStorage(p) {
  if (p.type === 'local') return fs.promises.access(config.filesDir, fs.constants.W_OK);
  const name = crypto.randomUUID();
  const probe = crypto.randomBytes(32);
  await transfer(p, 'put', name, probe, probe.length);
  try {
    const stream = await transfer(p, 'get', name);
    const chunks = [];
    for await (const chunk of stream) {
      if (chunk.length > 32 || chunks.length > 32) throw new Error('Invalid test object');
      chunks.push(chunk);
    }
    if (!Buffer.concat(chunks).equals(probe)) throw new Error('Storage test mismatch');
  } finally { await transfer(p, 'delete', name); }
}

export async function persistAttachment(userId, a) {
  const p = profile();
  const filename = a.filename || a.cid || 'unnamed';
  const contentType = a.contentType || 'application/octet-stream';
  const size = a.path ? a.size : a.content.length;
  const contentId = a.cid || '';
  const isInline = !!a.related;
  if (p.type === 'local') {
    if (!a.path) return { ...saveAttachmentBuffer(userId, filename, contentType, a.content, contentId), isInline };
    return { filename, contentType, size, contentId, isInline, path: a.path };
  }
  const name = crypto.randomUUID();
  try {
    await transfer(p, 'put', name, a.path || a.content, size);
  } catch {
    throw new Error('远程附件写入失败，请检查存储配置和可用空间');
  }
  if (a.temporary && a.path) await fs.promises.unlink(a.path).catch(() => {});
  return { filename, contentType, size, contentId, isInline, path: `storage:${p.id}:${name}` };
}

export async function attachmentStream(path) {
  const match = remote.exec(path);
  if (!match) {
    await fs.promises.access(path, fs.constants.R_OK);
    return fs.createReadStream(path);
  }
  try { return await transfer(profile(Number(match[1])), 'get', match[2]); }
  catch { throw new Error('远程附件读取失败'); }
}

// 同一文件可同时被草稿、发件副本和多个收件人引用。只清理最后一次删除后仍无引用的文件。
let cleaning = false;
export async function cleanAttachments() {
  if (cleaning) return;
  cleaning = true;
  try {
    const pending = q.all('SELECT path FROM attachment_cleanup WHERE due <= ? ORDER BY due LIMIT 100', Date.now());
    for (const { path: file } of pending) {
      try {
        if (!q.get('SELECT 1 FROM attachments WHERE path = ? LIMIT 1', file)) {
          const match = remote.exec(file);
          if (match) await transfer(profile(Number(match[1])), 'delete', match[2]);
          else {
            // 只接受由本应用在用户目录中创建的文件。spool 由原文清理流程负责。
            const dir = path.dirname(file);
            if (path.dirname(dir) === config.filesDir && /^\d+$/.test(path.basename(dir))
              && /^(?:[a-f0-9-]{36}|\d+-[a-f0-9]{12}(?:\.[^/\\]*)?)$/.test(path.basename(file))) {
              await fs.promises.rm(file, { force: true });
            }
          }
        }
        q.run('DELETE FROM attachment_cleanup WHERE path = ?', file);
      } catch {
        q.run('UPDATE attachment_cleanup SET due = ? WHERE path = ?', Date.now() + 3600_000, file);
        console.warn('[storage] 附件清理失败，将在一小时后重试');
      }
    }
  } finally { cleaning = false; }
}

// ---------- 附件过期策略与全局管理 ----------
export function attachmentRetentionDays() {
  const n = parseInt(getSetting('attachment_retention_days', '0'), 10);
  return Number.isInteger(n) && n > 0 ? Math.min(MAX_RETENTION_DAYS, n) : 0;
}

export function setAttachmentRetentionDays(days) {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 0 || n > MAX_RETENTION_DAYS) {
    throw new Error(`附件保存天数须为 0（永久保存）或 1–${MAX_RETENTION_DAYS} 的整数`);
  }
  setSetting('attachment_retention_days', String(n));
  return n;
}

function remoteStorageTypeMap() {
  const map = new Map();
  for (const row of q.all('SELECT id FROM storage_profiles')) {
    try { map.set(row.id, profile(row.id).type); }
    catch { map.set(row.id, 'remote'); }
  }
  return map;
}

export function attachmentStats(nowMs = Date.now()) {
  const retentionDays = attachmentRetentionDays();
  const cutoff = retentionDays > 0 ? nowMs - retentionDays * DAY_MS : -1;
  const row = q.get(
    `SELECT
       COUNT(*) AS totalCount,
       COALESCE(SUM(size), 0) AS totalBytes,
       SUM(CASE WHEN path NOT LIKE 'storage:%' THEN 1 ELSE 0 END) AS localCount,
       COALESCE(SUM(CASE WHEN path NOT LIKE 'storage:%' THEN size ELSE 0 END), 0) AS localBytes,
       SUM(CASE WHEN path LIKE 'storage:%' THEN 1 ELSE 0 END) AS remoteCount,
       COALESCE(SUM(CASE WHEN path LIKE 'storage:%' THEN size ELSE 0 END), 0) AS remoteBytes,
       SUM(CASE WHEN ? > 0 AND created_at <= ? THEN 1 ELSE 0 END) AS expiredCount
     FROM attachments`,
    retentionDays, cutoff
  );
  const pending = q.get('SELECT COUNT(*) AS c FROM attachment_cleanup').c;
  return {
    totalCount: row.totalCount || 0,
    totalBytes: row.totalBytes || 0,
    localCount: row.localCount || 0,
    localBytes: row.localBytes || 0,
    remoteCount: row.remoteCount || 0,
    remoteBytes: row.remoteBytes || 0,
    expiredCount: row.expiredCount || 0,
    pendingCleanupCount: pending || 0,
    retentionDays,
  };
}

export function listAllAttachments({ page = 1, pageSize = 30, q: term = '', location = 'all', expiredOnly = false } = {}) {
  const retentionDays = attachmentRetentionDays();
  const nowMs = Date.now();
  const cutoff = retentionDays > 0 ? nowMs - retentionDays * DAY_MS : -1;
  const limit = Math.max(1, Math.min(100, parseInt(pageSize, 10) || 30));
  const curPage = Math.max(1, parseInt(page, 10) || 1);
  const offset = (curPage - 1) * limit;

  const where = ['1=1'];
  const args = [];
  if (term) {
    const like = `%${String(term).trim()}%`;
    where.push("(a.filename LIKE ? OR u.address LIKE ? OR COALESCE(m.subject, '') LIKE ?)");
    args.push(like, like, like);
  }
  if (location === 'local') where.push("a.path NOT LIKE 'storage:%'");
  else if (location === 'remote') where.push("a.path LIKE 'storage:%'");
  if (expiredOnly) {
    if (retentionDays <= 0) where.push('1=0');
    else { where.push('a.created_at <= ?'); args.push(cutoff); }
  }
  const whereSql = where.join(' AND ');
  const total = q.get(
    `SELECT COUNT(*) AS c FROM attachments a
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN messages m ON m.id = a.message_id
     WHERE ${whereSql}`,
    ...args
  ).c;

  const rows = q.all(
    `SELECT a.id, a.message_id, a.user_id, a.filename, a.content_type, a.size, a.path, a.is_inline, a.created_at,
            COALESCE(u.address, '') AS user_address,
            COALESCE(m.subject, '') AS subject,
            COALESCE(m.is_draft, 0) AS is_draft
     FROM attachments a
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN messages m ON m.id = a.message_id
     WHERE ${whereSql}
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT ? OFFSET ?`,
    ...args, limit, offset
  );

  const typeMap = remoteStorageTypeMap();
  const attachments = rows.map(r => {
    const match = remote.exec(r.path);
    const storage = match ? (typeMap.get(Number(match[1])) || 'remote') : 'local';
    const expiresAt = retentionDays > 0 ? r.created_at + retentionDays * DAY_MS : null;
    return {
      id: r.id,
      message_id: r.message_id,
      user_id: r.user_id,
      user_address: r.user_address,
      subject: r.subject,
      is_draft: !!r.is_draft,
      filename: r.filename,
      content_type: r.content_type,
      size: r.size,
      is_inline: !!r.is_inline,
      storage,
      created_at: r.created_at,
      expires_at: expiresAt,
      is_expired: expiresAt !== null && expiresAt <= nowMs,
    };
  });

  return { attachments, total, page: curPage, pageSize: limit, retentionDays, stats: attachmentStats(nowMs) };
}

export async function deleteAttachmentsByIds(ids) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isSafeInteger))];
  if (!cleanIds.length) return { deleted: 0, freedBytes: 0, filenames: [] };
  const ph = cleanIds.map(() => '?').join(',');
  const rows = q.all(`SELECT id, message_id, user_id, path, size, filename FROM attachments WHERE id IN (${ph})`, ...cleanIds);
  if (!rows.length) return { deleted: 0, freedBytes: 0, filenames: [] };

  const msgIds = new Set();
  const userDelta = new Map();
  const paths = new Set();
  let freedBytes = 0;

  const delPh = rows.map(() => '?').join(',');
  db.exec('BEGIN');
  try {
    q.run(`DELETE FROM attachments WHERE id IN (${delPh})`, ...rows.map(r => r.id));
    for (const r of rows) {
      msgIds.add(r.message_id);
      paths.add(r.path);
      freedBytes += r.size || 0;
      userDelta.set(r.user_id, (userDelta.get(r.user_id) || 0) + (r.size || 0));
    }
    for (const mid of msgIds) {
      const hasMore = q.get('SELECT 1 FROM attachments WHERE message_id = ? LIMIT 1', mid);
      q.run('UPDATE messages SET has_attachments = ? WHERE id = ?', hasMore ? 1 : 0, mid);
    }
    for (const [uid, bytes] of userDelta) {
      if (bytes > 0) q.run('UPDATE users SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?', bytes, uid);
    }
    for (const file of paths) {
      if (!q.get('SELECT 1 FROM attachments WHERE path = ? LIMIT 1', file)) {
        q.run('INSERT OR REPLACE INTO attachment_cleanup(path, due) VALUES(?, 0)', file);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  await cleanAttachments();
  return { deleted: rows.length, freedBytes, filenames: rows.map(r => r.filename) };
}

let purging = false;
export async function purgeExpiredAttachments(nowMs = Date.now()) {
  if (purging) return { purged: 0, freedBytes: 0 };
  const days = attachmentRetentionDays();
  if (days <= 0) return { purged: 0, freedBytes: 0 };
  purging = true;
  let purged = 0, freedBytes = 0;
  try {
    const cutoff = nowMs - days * DAY_MS;
    for (;;) {
      const batch = q.all('SELECT id FROM attachments WHERE created_at <= ? ORDER BY id LIMIT 200', cutoff).map(r => r.id);
      if (!batch.length) break;
      const res = await deleteAttachmentsByIds(batch);
      purged += res.deleted;
      freedBytes += res.freedBytes;
      if (batch.length < 200) break;
    }
    if (purged > 0) {
      audit(null, 'system', 'storage.purge_expired', `自动清理 ${purged} 个过期附件（策略 ${days} 天，释放 ${freedBytes} B）`);
    }
    return { purged, freedBytes };
  } finally { purging = false; }
}
