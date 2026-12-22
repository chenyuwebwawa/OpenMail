import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { Splitter } from '@zone-eu/mailsplit';
import mailparser from 'mailparser';
import { config } from '../config.js';
import { q } from '../db.js';
import { MiB } from './limits.js';

const root = path.join(config.filesDir, 'spool');
const active = new Set();
const memoryLimit = 8 * MiB;

// 每封大邮件只有一份原文，所有收件人和外发队列共享。清理时必须等最后一个引用消失。
export async function releaseSpool(rawPath) {
  if (!rawPath) return;
  active.delete(rawPath);
  const dir = path.dirname(rawPath);
  if (path.dirname(dir) !== root || path.basename(rawPath) !== 'message.eml') return;
  if (q.get('SELECT 1 FROM messages WHERE raw_path = ? LIMIT 1', rawPath)
    || q.get('SELECT 1 FROM outbound_queue WHERE raw_path = ? AND status = ?', rawPath, 'queued')) return;
  await fs.promises.rm(dir, { recursive: true, force: true });
}

export async function sweepSpool() {
  if (!fs.existsSync(root)) return;
  for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
    const file = path.join(root, entry.name, 'message.eml');
    if (!active.has(file)) await releaseSpool(file);
  }
}

// DATA 超限或落盘失败后仍读到结束标志，以便发送正确的 SMTP 响应。
export async function receiveData(stream, limit, quota, submission) {
  const chunks = [];
  let size = 0, file, rawPath, error;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit || size > quota || error) {
        chunks.length = 0;
        continue;
      }
      try {
        if (!file && size <= memoryLimit) {
          chunks.push(chunk);
          continue;
        }
        if (!file) {
          const dir = path.join(root, randomUUID());
          await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
          rawPath = path.join(dir, 'message.eml');
          active.add(rawPath);
          file = await fs.promises.open(rawPath, 'wx', 0o600);
          await file.writeFile(sanitizeEnvelope(Buffer.concat(chunks), submission));
          chunks.length = 0;
        }
        await file.writeFile(chunk);
      } catch (err) { error = err; }
    }
    if (size > limit || stream.sizeExceeded) throw Object.assign(new Error('5.3.4 Message exceeds size limit of ' + limit + ' bytes'), { responseCode: 552 });
    if (size > quota) throw Object.assign(new Error('4.2.2 Mailbox full'), { responseCode: 452 });
    if (error) throw error;
    if (file) await file.close();
    return { size, rawPath, raw: rawPath ? null : sanitizeEnvelope(Buffer.concat(chunks), submission) };
  } catch (err) {
    await file?.close().catch(() => {});
    await releaseSpool(rawPath);
    throw err;
  }
}

function sanitizeEnvelope(buf, submission) {
  if (!submission) return buf;
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) throw new Error('Missing SMTP header delimiter');
  const head = buf.subarray(0, end).toString('latin1');
  if (!/^bcc:/im.test(head)) return buf;
  const lines = head.split(/\r\n(?![ \t])/).filter(line => !/^bcc:/i.test(line));
  return Buffer.concat([Buffer.from(lines.join('\r\n'), 'latin1'), buf.subarray(end)]);
}

// 通过 MIME 分段器将大附件逐块解码到文件。mailparser 只接收有限的正文和 MIME 结构。
export async function parseMessage(raw, rawPath) {
  const options = { keepCidLinks: true, skipImageLinks: true, skipTextToHtml: true };
  if (!rawPath) return mailparser.simpleParser(raw, options);
  const preview = [], files = [];
  let decoder, finished, failure, textBytes = 0, structure = 0, parts = 0;
  const finishPart = async () => {
    if (!decoder) return;
    decoder.end();
    await finished;
    decoder = null;
    if (failure) throw failure;
  };
  const split = new Splitter({ ignoreEmbedded: true, maxHeadSize: MiB });
  try {
    await pipeline(fs.createReadStream(rawPath), split, async source => {
      for await (const part of source) {
        if (part.type !== 'body') {
          await finishPart();
          const bytes = part.type === 'node' ? part.getHeaders() : part.value;
          structure += bytes.length;
          if (structure > 4 * MiB || parts > 2000) throw new Error('Excessive MIME structure');
          preview.push(bytes);
          if (part.type !== 'node') continue;
          parts++;
          if (part.multipart || (part.disposition !== 'attachment' && /^(text\/(plain|html)|message\/delivery-status)$/i.test(part.contentType || 'text/plain'))) continue;
          const filename = part.filename || 'attachment';
          const file = path.join(path.dirname(rawPath), 'part-' + parts);
          const cid = (part.headers.getFirst('content-id') || '').replace(/^content-id:\s*|[<>]/gi, '').trim();
          files.push({ filename, contentType: part.contentType || 'application/octet-stream', path: file, temporary: true, cid, related: !!cid && part.disposition !== 'attachment' });
          decoder = part.getDecoder();
          finished = pipeline(decoder, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 })).catch(err => {
            failure = err;
            split.destroy(err);
          });
        } else if (decoder) {
          if (failure) throw failure;
          if (!decoder.write(part.value)) await once(decoder, 'drain');
        } else if (textBytes < 2 * MiB) {
          const chunk = part.value.subarray(0, 2 * MiB - textBytes);
          textBytes += chunk.length;
          preview.push(chunk);
        }
      }
      await finishPart();
    });
  } finally {
    decoder?.destroy();
    await finished;
  }
  const mail = await mailparser.simpleParser(Buffer.concat(preview), options);
  for (const file of files) file.size = (await fs.promises.stat(file.path)).size;
  mail.attachments = files;
  return mail;
}
