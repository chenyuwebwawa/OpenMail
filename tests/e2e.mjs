// OpenMail 端到端测试：覆盖 API / SMTP / Submission / IMAP / POP3 / 2FA / 管理端
// 运行: npm test（需先启动服务: npm start）
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.TEST_BASE || 'http://localhost:3000';
const SMTP_PORT = parseInt(process.env.TEST_SMTP || '2525');
const SUBMIT_PORT = parseInt(process.env.TEST_SUBMIT || '2587');
const IMAP_PORT = parseInt(process.env.TEST_IMAP || '1143');
const POP3_PORT = parseInt(process.env.TEST_POP3 || '1110');

let passed = 0, failed = 0;
const failures = [];
function ok(name, cond, extra = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(name + (extra ? ` — ${extra}` : '')); console.log(`  ✗ ${name} ${extra}`); }
}

async function api(method, urlPath, { token, body } = {}) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = {};
  try { json = await res.json(); } catch {}
  return { status: res.status, json, headers: res.headers };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (fn, timeoutMs = 8000, step = 300) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
};

// 发送原始 SMTP 邮件（用于 MX 端口测试）
function sendRawSmtp({ port, from, to, data }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {});
    let step = 0; const cmds = [`HELO tester.example`, `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, 'DATA'];
    let buffer = '';
    sock.on('data', (d) => {
      buffer += d.toString();
      if (buffer.includes('\n')) {
        const lines = buffer.split(/\r?\n/).filter(Boolean);
        const last = lines[lines.length - 1];
        buffer = '';
        if (last.startsWith('2') || last.startsWith('3')) {
          if (step < cmds.length) { sock.write(cmds[step] + '\r\n'); step++; }
          else if (step === cmds.length) { sock.write(data + '\r\n.\r\n'); step++; }
          else { sock.write('QUIT\r\n'); sock.end(); resolve(true); }
        } else { sock.destroy(); reject(new Error('SMTP error: ' + last)); }
      }
    });
    sock.on('error', reject);
    setTimeout(() => { sock.destroy(); reject(new Error('SMTP timeout')); }, 8000);
  });
}

// POP3 客户端（简易）
function pop3({ user, pass }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: POP3_PORT }, () => {});
    let buffer = '';
    const lines = [];
    sock.on('data', (d) => {
      buffer += d.toString('binary');
      let idx;
      while ((idx = buffer.indexOf('\r\n')) !== -1) {
        lines.push(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
      }
      if (lines.length >= 8) {
        sock.write('QUIT\r\n');
        sock.end();
        resolve(lines);
      }
    });
    sock.on('error', reject);
    sock.write(`USER ${user}\r\n`);
    sock.write(`PASS ${pass}\r\n`);
    sock.write('STAT\r\n');
    sock.write('LIST\r\n');
    setTimeout(() => { try { sock.destroy(); } catch {} reject(new Error('POP3 timeout')); }, 8000);
    sock.on('close', () => { if (lines.length) resolve(lines); });
  });
}

// ---------------- 内进程 Mock OpenAI 兼容服务（AI 测试完全离线） ----------------
const MOCK_AI_KEY = 'sk-mock-1234567890abcdef';
function startMockAiServer() {
  const state = { lastRequest: null, requests: [] };
  const htmlTemplate = '<!DOCTYPE html><html><head><title>AI 模板</title></head><body><table><tr><td>mock</td></tr></table></body></html>';
  function replyFor(body) {
    const joined = JSON.stringify(body.messages || []).toLowerCase();
    if (joined.includes('anti-spam & phishing classifier')) {
      if (joined.includes('paypa1') || joined.includes('账号异常') || joined.includes('phish-demo')) {
        return JSON.stringify({
          verdict: 'phishing',
          confidence: 0.96,
          score_delta: 6.5,
          category: 'phishing',
          reason: '疑似伪造品牌安全警告并诱导点击钓鱼链接',
        });
      }
      return JSON.stringify({
        verdict: 'ham',
        confidence: 0.93,
        score_delta: -1.0,
        category: 'normal',
        reason: '正常日常往来邮件',
      });
    }
    if (joined.includes('email analysis assistant')) {
      return JSON.stringify({ summary: 'Mock 摘要', key_points: ['要点一', '要点二'], sentiment: 'neutral', action_items: ['回复确认'], suggested_reply_hint: '建议礼貌回复' });
    }
    if (joined.includes('expert email editor')) {
      return JSON.stringify({ body_html: '<p>已润色的邮件正文</p>', notes: ['优化了措辞'] });
    }
    if (joined.includes('subject line specialist')) {
      return JSON.stringify({ subjects: ['备选主题 A', '备选主题 B', '备选主题 C'] });
    }
    if (joined.includes('3 distinct smart reply')) {
      return JSON.stringify({ replies: [
        { label: '确认收到', tone: 'friendly', body_html: '<p>收到，感谢！</p>' },
        { label: '约时间沟通', tone: 'professional', body_html: '<p>方便周三下午沟通吗？</p>' },
      ] });
    }
    if (joined.includes('extract calendar events')) {
      return JSON.stringify({ found: true, title: '产品评审会', start: '2026-12-25T10:00', end: '2026-12-25T11:00', location: '会议室 A', note: '评审新版本' });
    }
    if (joined.includes('email q&a assistant')) {
      return '根据邮件内容，截止日期是本周五下午 5 点。';
    }
    if (joined.includes('security & phishing analyst')) {
      return JSON.stringify({ risk: 'low', summary: '未发现明显钓鱼特征', flags: ['发件人正常'], advice: '可正常回复' });
    }
    if (joined.includes('executive email briefing')) {
      const userJson = body.messages?.[1]?.content || '[]';
      let firstId = 1;
      try { firstId = JSON.parse(userJson)[0]?.id || 1; } catch {}
      return JSON.stringify({ overview: '共收到多封测试邮件', urgent: [{ id: firstId, subject: '重要邮件', from: 'bob@localhost', reason: '需要尽快回复' }], action_items: ['确认周报'], notifications: ['系统通知'], suggestion: '优先回复重要邮件' });
    }
    if (joined.includes('filtering requests')) {
      return JSON.stringify({ name: 'GitHub 通知归档', field: 'from', operator: 'contains', value: 'github.com', action: 'mark_read', folderId: null, explanation: '自动将来自 github.com 的通知标为已读' });
    }
    if (joined.includes('template designer')) return htmlTemplate;
    if (joined.includes('translator')) return '这是译文内容';
    if (joined.includes('json') && joined.includes('subject')) return JSON.stringify({ subject: 'AI 主题', body_html: '<p>AI 正文</p>' });
    return 'OK';
  }
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch {}
      state.lastRequest = { method: req.method, url: req.url, auth: req.headers.authorization || '', body };
      state.requests.push(state.lastRequest);
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        if (body?.model === 'retry-model' && body.max_tokens !== undefined) {
          return send(400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", type: 'invalid_request_error' } });
        }
        if (body?.model === 'thinking-model') {
          return send(200, { choices: [{ message: { role: 'assistant', content: '', reasoning_content: '先分析用户意图…' }, finish_reason: 'length' }] });
        }
        if (JSON.stringify(body?.messages || []).includes('[FAIL_OPEN_TEST]')) {
          return send(500, { error: { message: 'simulated upstream outage for fail-open test' } });
        }
        return send(200, { choices: [{ message: { role: 'assistant', content: replyFor(body || {}) }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        return send(200, { object: 'list', data: [{ id: 'mock-gpt' }, { id: 'mock-reasoner' }] });
      }
      send(404, { error: { message: `mock AI: unknown route ${req.method} ${req.url}` } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        base: `http://127.0.0.1:${port}`,
        state,
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}

// ---------------- 主流程 ----------------
async function main() {
  console.log('\n== 1. 健康检查 ==');
  const health = await api('GET', '/api/auth/me');
  ok('HTTP 服务响应', health.status === 401);

  console.log('\n== 2. 注册 / 登录 ==');
  const pw = 'TestPass123!';
  const regA = await api('POST', '/api/auth/register', { body: { address: 'alice@localhost', password: pw, displayName: 'Alice' } });
  const regB = await api('POST', '/api/auth/register', { body: { address: 'bob@localhost', password: pw, displayName: 'Bob' } });
  if (regA.status === 409) console.log('  (用户已存在，继续)');
  const loginA = await api('POST', '/api/auth/login', { body: { address: 'alice@localhost', password: pw } });
  const loginB = await api('POST', '/api/auth/login', { body: { address: 'bob@localhost', password: pw } });
  ok('alice 登录', loginA.status === 200 && loginA.json.token, JSON.stringify(loginA.json));
  ok('bob 登录', loginB.status === 200 && loginB.json.token, JSON.stringify(loginB.json));
  const tokA = loginA.json.token, tokB = loginB.json.token;
  const badLogin = await api('POST', '/api/auth/login', { body: { address: 'alice@localhost', password: 'wrong' } });
  ok('错误密码被拒绝', badLogin.status === 401);

  console.log('\n== 3. 站内发信 / 收信 / 线程 ==');
  const send1 = await api('POST', '/api/send', {
    token: tokA,
    body: { to: 'bob@localhost', subject: '项目周报 #1', html: '<p>这是 <b>第一封</b> 周报，包含要点。</p>', text: '这是第一封周报，包含要点。' },
  });
  ok('alice → bob 发信成功', send1.status === 200 && send1.json.sentId, JSON.stringify(send1.json));
  const gotIt = await until(async () => {
    const inbox = await api('GET', '/api/messages?folderId=', { token: tokB });
    return inbox.json.messages?.some(m => m.subject.includes('项目周报 #1'));
  });
  ok('bob 收件箱收到邮件', gotIt);
  const inboxB = await api('GET', '/api/messages?folderId=', { token: tokB });
  const msg1 = inboxB.json.messages.find(m => m.subject.includes('项目周报 #1'));
  const detail = await api('GET', `/api/messages/${msg1.id}`, { token: tokB });
  ok('邮件详情含 HTML 正文', detail.status === 200 && detail.json.message.body_html.includes('第一封'));
  ok('自动标记已读', detail.json.message.is_read === 1);

  // 回复 → 线程聚合（线程 id 是按用户空间隔离的，需在同一用户的消息间比较）
  const reply = await api('POST', '/api/send', {
    token: tokB, body: { to: 'alice@localhost', subject: 'Re: 项目周报 #1', text: '收到，谢谢！',
      inReplyTo: detail.json.message.message_id, references: detail.json.message.message_id },
  });
  ok('bob 回复成功', reply.status === 200, JSON.stringify(reply.json));
  await until(async () => {
    const inbox = await api('GET', '/api/messages?folderId=', { token: tokA });
    return inbox.json.messages?.some(m => m.subject.includes('Re: 项目周报'));
  });
  const aliceSearch = await api('GET', '/api/search?q=项目周报', { token: tokA });
  const aOrig = aliceSearch.json.messages.find(m => m.subject.includes('项目周报 #1'));
  const aReply = aliceSearch.json.messages.find(m => m.subject.includes('Re: 项目周报'));
  ok('alice 收到回复且线程聚合一致', aOrig && aReply && aOrig.thread_id === aReply.thread_id,
    `orig=${aOrig?.thread_id} reply=${aReply?.thread_id}`);

  console.log('\n== 4. 草稿 / 定时发送 ==');
  const draft = await api('POST', '/api/drafts', { token: tokA, body: { to: 'bob@localhost', subject: '草稿测试', text: '自动保存的草稿' } });
  ok('创建草稿', draft.status === 200 && draft.json.draftId);
  const upd = await api('PUT', `/api/drafts/${draft.json.draftId}`, { token: tokA, body: { to: 'bob@localhost', subject: '草稿测试(已修改)', text: '更新后的内容' } });
  ok('自动保存更新草稿', upd.status === 200);
  const draftFolder = await api('GET', '/api/messages?folderId=', { token: tokA });
  const draftsF = await api('GET', '/api/folders', { token: tokA });
  const draftsFolder = draftsF.json.folders.find(f => f.type === 'drafts');
  const draftsList = await api('GET', `/api/messages?folderId=${draftsFolder.id}`, { token: tokA });
  ok('草稿出现在草稿箱', draftsList.json.messages.some(m => m.id === draft.json.draftId));

  // 定时发送: 3 秒后
  const sched = await api('POST', '/api/send', {
    token: tokA, draftId: draft.json.draftId,
    body: { to: 'bob@localhost', subject: '定时邮件 ' + Date.now(), text: '这是定时发送的邮件', scheduledAt: Date.now() + 3000 },
  });
  ok('定时发送已排队', sched.status === 200 && sched.json.scheduled === true, JSON.stringify(sched.json));
  const schedArrived = await until(async () => {
    const inbox = await api('GET', '/api/messages?folderId=', { token: tokB });
    return inbox.json.messages?.some(m => m.subject.startsWith('定时邮件'));
  }, 30000);
  ok('定时邮件到点投递', schedArrived);

  console.log('\n== 5. 附件 ==');
  const content = Buffer.from('Hello attachment 内容 ' + 'x'.repeat(100)).toString('base64');
  const att = await api('POST', '/api/attachments', { token: tokA, body: { draftId: null, filename: '测试附件.txt', contentType: 'text/plain', data: content } });
  ok('上传附件', att.status === 200 && att.json.id, JSON.stringify(att.json));
  const draft2 = await api('POST', '/api/drafts', { token: tokA, body: { to: 'bob@localhost', subject: '带附件的邮件', text: '见附件' } });
  const attachToDraft = await fetch(BASE + '/api/attachments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
    body: JSON.stringify({ draftId: draft2.json.draftId, filename: '测试附件.txt', contentType: 'text/plain', data: content }),
  });
  ok('附件挂到草稿', attachToDraft.status === 200);
  const sendAtt = await api('POST', '/api/send', { token: tokA, body: { draftId: draft2.json.draftId, to: 'bob@localhost', subject: '带附件的邮件', text: '见附件' } });
  ok('发送带附件邮件', sendAtt.status === 200, JSON.stringify(sendAtt.json));
  await until(async () => {
    const inbox = await api('GET', '/api/messages?folderId=', { token: tokB });
    return inbox.json.messages?.some(m => m.subject === '带附件的邮件');
  });
  const inboxB2 = await api('GET', '/api/messages?folderId=', { token: tokB });
  const attMsg = inboxB2.json.messages.find(m => m.subject === '带附件的邮件');
  const attDetail = await api('GET', `/api/messages/${attMsg.id}`, { token: tokB });
  ok('收件方看到附件', attDetail.json.message.attachments?.length > 0, JSON.stringify(attDetail.json.message.attachments || []));
  const dl = await fetch(BASE + `/api/attachments/${attDetail.json.message.attachments[0].id}/download`, { headers: { Authorization: `Bearer ${tokB}` } });
  const dlText = await dl.text();
  ok('附件下载内容一致', dl.status === 200 && dlText.includes('Hello attachment 内容'));

  console.log('\n== 6. MX 端口 2525 外部来信（SPF/DKIM/DMARC + 反垃圾）==');
  const raw = [
    'From: External Sender <news@example-external.com>',
    'To: alice@localhost',
    'Subject: External newsletter test',
    'Message-ID: <ext-1@example-external.com>',
    'Date: ' + new Date().toUTCString(),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'Hello from the outside world, this is a normal message.',
  ].join('\r\n');
  let mxOk = true;
  try { await sendRawSmtp({ port: SMTP_PORT, from: 'news@example-external.com', to: 'alice@localhost', data: raw }); }
  catch (e) { mxOk = false; console.log('  MX 错误:', e.message); }
  ok('外部邮件经 MX 投递成功', mxOk);
  const extArrived = await until(async () => {
    const inbox = await api('GET', '/api/messages?folderId=', { token: tokA });
    return inbox.json.messages?.some(m => m.subject === 'External newsletter test');
  });
  ok('外部邮件进入 alice 收件箱', extArrived);
  const aliceInbox2 = await api('GET', '/api/messages?folderId=', { token: tokA });
  const extMsg = aliceInbox2.json.messages.find(m => m.subject === 'External newsletter test');
  ok('记录了认证结果(auth_results)', !!extMsg?.auth_results, extMsg?.auth_results);

  console.log('\n== 7. Submission 587 发信 ==');
  const subTransport = nodemailer.createTransport({
    host: '127.0.0.1', port: SUBMIT_PORT, secure: false, ignoreTLS: true,
    auth: { user: 'alice@localhost', pass: pw },
  });
  const subResult = await subTransport.sendMail({
    from: 'alice@localhost', to: 'bob@localhost',
    subject: 'Via Thunderbird-like submission', text: 'Sent through SMTP submission port.',
  });
  ok('SASL 认证发信成功', !!subResult.messageId, JSON.stringify(subResult.response || ''));
  const subArrived = await until(async () => {
    const inbox = await api('GET', '/api/messages?folderId=', { token: tokB });
    return inbox.json.messages?.some(m => m.subject === 'Via Thunderbird-like submission');
  });
  ok('submission 投递到 bob', subArrived);
  const badAuth = nodemailer.createTransport({ host: '127.0.0.1', port: SUBMIT_PORT, secure: false, ignoreTLS: true, auth: { user: 'alice@localhost', pass: 'nope' } });
  let rejected = false;
  try { await badAuth.sendMail({ from: 'alice@localhost', to: 'bob@localhost', subject: 'x', text: 'x' }); }
  catch { rejected = true; }
  ok('错误密码被 Submission 拒绝', rejected);

  console.log('\n== 8. IMAP ==');
  const client = new ImapFlow({ host: '127.0.0.1', port: IMAP_PORT, secure: false, auth: { user: 'bob@localhost', pass: pw }, logger: false, tls: { rejectUnauthorized: false } });
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  let imapCount = 0, firstSubject = '', imapUid = 0;
  try {
    for await (const msg of client.fetch({ all: true }, { envelope: true, flags: true, uid: true, size: true })) {
      imapCount++;
      if (!firstSubject) { firstSubject = msg.envelope?.subject || ''; imapUid = msg.uid; }
    }
  } finally { lock.release(); }
  ok('IMAP SELECT+FETCH 成功', imapCount > 0, `count=${imapCount}`);
  ok('IMAP ENVELOPE 主题正确', firstSubject.length > 0, firstSubject);
  // STORE 标记
  const storeOk = await client.messageFlagsAdd({ uid: imapUid }, ['\\Flagged'], { uid: true });
  ok('IMAP STORE 加星', storeOk === true);
  // SEARCH
  const found = await client.search({ subject: '周报' }, { uid: true });
  ok('IMAP SEARCH 按主题', Array.isArray(found) && found.length > 0, JSON.stringify(found));
  // APPEND
  const appendOk = await client.append('INBOX', 'Subject: IMAP appended\r\nFrom: tester@x.com\r\n\r\nAppended body', ['\\Seen']);
  ok('IMAP APPEND', !!appendOk);
  // LIST
  const mailboxes = (await client.list()).map(m => m.path);
  ok('IMAP LIST 文件夹', mailboxes.some(n => String(n).toUpperCase() === 'INBOX') && mailboxes.length >= 5, mailboxes.join(','));
  await client.logout();

  console.log('\n== 9. POP3 ==');
  const popLines = await pop3({ user: 'alice@localhost', pass: pw }).catch(e => { console.log('  POP3 错误:', e.message); return []; });
  ok('POP3 认证+STAT+LIST', popLines.some(l => l.startsWith('+OK')), popLines.slice(0, 6).join(' | '));

  console.log('\n== 10. 文件夹 / 批量操作 / 归档 / 清空 ==');
  const runTag = Date.now().toString(36);
  const newFolder = await api('POST', '/api/folders', { token: tokB, body: { name: '项目文件' } });
  ok('创建自定义文件夹', newFolder.status === 200 || newFolder.status === 409);
  const foldersB = await api('GET', '/api/folders', { token: tokB });
  const projFolder = foldersB.json.folders.find(f => f.name === '项目文件');
  const someMsgs = (await api('GET', '/api/messages?folderId=', { token: tokB })).json.messages.slice(0, 2).map(m => m.id);
  const batchMove = await api('POST', '/api/messages/batch', { token: tokB, body: { ids: someMsgs, action: 'move', folderId: projFolder.id } });
  ok('批量移动', batchMove.status === 200);
  const inProj = await api('GET', `/api/messages?folderId=${projFolder.id}`, { token: tokB });
  ok('邮件已移动到目标文件夹', inProj.json.messages.length >= 2);
  const batchTrash = await api('POST', '/api/messages/batch', { token: tokB, body: { ids: someMsgs, action: 'trash' } });
  ok('批量删除到垃圾箱', batchTrash.status === 200);
  const starBatch = await api('POST', '/api/messages/batch', { token: tokB, body: { ids: someMsgs.slice(0, 1), action: 'star' } });
  ok('批量加星', starBatch.status === 200);
  const archiveRes = await api('POST', '/api/archive-read', { token: tokA });
  ok('一键归档已读', archiveRes.status === 200);
  const emptyTrash = await api('POST', '/api/folders/trash/empty', { token: tokB });
  ok('清空垃圾箱', emptyTrash.status === 200 && emptyTrash.json.deleted >= 0);

  console.log('\n== 11. 搜索 / 过滤规则 / 黑名单 ==');
  const searchRes = await api('GET', '/api/search?q=周报', { token: tokA });
  ok('全文搜索', searchRes.status === 200 && searchRes.json.messages.length > 0);
  // 过滤规则：来自 example-external.com 的自动移动到 项目文件
  const fltFolder = await api('POST', '/api/folders', { token: tokA, body: { name: '外部订阅' } });
  const foldersA = await api('GET', '/api/folders', { token: tokA });
  const targetF = foldersA.json.folders.find(f => f.name === '外部订阅');
  const flt = await api('POST', '/api/filters', { token: tokA, body: { name: '外部订阅规则', field: 'from', operator: 'contains', value: 'example-external.com', action: 'move_to', folderId: targetF.id } });
  ok('创建过滤规则', flt.status === 200);
  const raw2 = raw.replace('External newsletter test', 'Filtered newsletter test');
  try { await sendRawSmtp({ port: SMTP_PORT, from: 'news@example-external.com', to: 'alice@localhost', data: raw2 }); } catch {}
  const filtered = await until(async () => {
    const list = await api('GET', `/api/messages?folderId=${targetF.id}`, { token: tokA });
    return list.json.messages?.some(m => m.subject === 'Filtered newsletter test');
  }, 8000);
  ok('过滤规则自动归类', filtered);
  // bob 黑名单 example-external.com
  const bl = await api('POST', '/api/blacklist', { token: tokB, body: { pattern: 'example-external.com' } });
  ok('添加用户黑名单', bl.status === 200);
  const raw3 = raw.replace('To: alice@localhost', 'To: bob@localhost').replace('Subject: External newsletter test', 'Subject: Blacklisted mail');
  try { await sendRawSmtp({ port: SMTP_PORT, from: 'news@example-external.com', to: 'bob@localhost', data: raw3 }); } catch {}
  const junkB = await until(async () => {
    const folders = await api('GET', '/api/folders', { token: tokB });
    const junk = folders.json.folders.find(f => f.type === 'junk');
    const list = await api('GET', `/api/messages?folderId=${junk.id}`, { token: tokB });
    return list.json.messages?.some(m => m.subject === 'Blacklisted mail');
  }, 8000);
  ok('黑名单邮件进入垃圾邮件', junkB);

  console.log('\n== 12. 通讯录 ==');
  const c1 = await api('POST', '/api/contacts', { token: tokA, body: { name: '张三', email: `zhangsan-${runTag}@corp.com`, organization: 'ABC公司', phone: '13800138000' } });
  ok('新建联系人', c1.status === 200);
  const groupName = `客户-${runTag}`;
  const group = await api('POST', '/api/contact-groups', { token: tokA, body: { name: groupName } });
  ok('新建分组', group.status === 200, JSON.stringify(group.json));
  const updC = await api('PUT', `/api/contacts/${c1.json.id}`, { token: tokA, body: { groupId: group.json.id } });
  ok('联系人加入分组', updC.status === 200);
  const imp = await api('POST', '/api/contacts/import', { token: tokA, body: { format: 'csv', data: `Name,Email\n李四,lisi-${runTag}@corp.com\n王五,wangwu-${runTag}@corp.com` } });
  ok('CSV 导入', imp.status === 200 && imp.json.imported === 2, JSON.stringify(imp.json));
  const vcardImp = await api('POST', '/api/contacts/import', { token: tokA, body: { format: 'vcard', data: `BEGIN:VCARD\nVERSION:3.0\nFN:赵六\nEMAIL:zhaoliu-${runTag}@corp.com\nEND:VCARD` } });
  ok('vCard 导入', vcardImp.status === 200 && vcardImp.json.imported === 1);
  const exp = await fetch(BASE + '/api/contacts/export?format=vcard', { headers: { Authorization: `Bearer ${tokA}` } });
  const expText = await exp.text();
  ok('vCard 导出', exp.status === 200 && expText.includes('BEGIN:VCARD') && expText.includes(`zhangsan-${runTag}@corp.com`));
  const auto = await api('GET', `/api/autocomplete?q=zhangsan-${runTag}`, { token: tokA });
  ok('收件人自动补全', auto.status === 200 && auto.json.suggestions.length > 0);

  console.log('\n== 13. 2FA ==');
  const { totpCode } = await import('../server/util/crypto.js');
  const setup = await api('POST', '/api/auth/2fa/setup', { token: tokA });
  ok('2FA 密钥生成', setup.status === 200 && setup.json.secret && setup.json.uri.includes('otpauth://'), JSON.stringify(setup.json));
  const enable = await api('POST', '/api/auth/2fa/enable', { token: tokA, body: { code: totpCode(setup.json.secret) } });
  ok('2FA 启用', enable.status === 200);
  const login2 = await api('POST', '/api/auth/login', { body: { address: 'alice@localhost', password: pw } });
  ok('登录要求 2FA', login2.json.need2fa === true && login2.json.ticket);
  const verify2 = await api('POST', '/api/auth/login/2fa', { body: { ticket: login2.json.ticket, code: totpCode(setup.json.secret) } });
  ok('2FA 验证通过并登录', verify2.status === 200 && verify2.json.token);
  const wrong2 = await api('POST', '/api/auth/login', { body: { address: 'bob@localhost', password: pw } });
  const wrongVerify = await api('POST', '/api/auth/login/2fa', { body: { ticket: wrong2.json.ticket, code: '000000' } });
  ok('错误 2FA 码被拒', wrongVerify.status === 401);
  const disable = await api('POST', '/api/auth/2fa/disable', { token: verify2.json.token, body: { code: totpCode(setup.json.secret) } });
  ok('关闭 2FA', disable.status === 200);

  console.log('\n== 14. 管理端 ==');
  const adminLogin = await api('POST', '/api/auth/login', { body: { address: 'admin@localhost', password: 'wrong-password' } });
  ok('管理端拒绝错误密码', adminLogin.status === 401);
  // 从凭据文件读取管理员密码
  const credPath = path.join(__dirname, '..', 'data', 'admin-credentials.txt');
  const adminPass = process.env.ADMIN_PASS || (fs.existsSync(credPath) ? (fs.readFileSync(credPath, 'utf8').match(/密码: (.+)/) || [])[1] : null);
  if (adminPass) {
    const al = await api('POST', '/api/auth/login', { body: { address: 'admin@localhost', password: adminPass } });
    ok('管理员登录', al.status === 200 && al.json.user.role === 'admin');
    const tokAdmin = al.json.token;
    const stats = await api('GET', '/api/admin/stats', { token: tokAdmin });
    ok('仪表盘统计', stats.status === 200 && stats.json.users >= 3 && stats.json.chart.length === 14);
    const domRes = await api('POST', '/api/admin/domains', { token: tokAdmin, body: { name: 'test-domain.com' } });
    ok('添加域名+DKIM', domRes.status === 200 || domRes.status === 409);
    let domId = domRes.json.id;
    if (!domId) {
      const dl = await api('GET', '/api/admin/domains', { token: tokAdmin });
      domId = dl.json.domains.find(d => d.name === 'test-domain.com')?.id;
    }
    const dns = await api('GET', `/api/admin/domains/${domId}/dns?ip=1.2.3.4`, { token: tokAdmin });
    ok('DNS 记录生成(A/MX/SPF/DKIM/DMARC)',
      dns.json.records?.length === 6 &&
      dns.json.records.some(r => r.type.includes('DKIM') && r.value.includes('v=DKIM1')) &&
      dns.json.records.some(r => r.type === 'MX'), JSON.stringify(dns.json.records?.map(r => r.type)));
    const chk = await api('GET', `/api/admin/domains/${domId}/check?ip=1.2.3.4`, { token: tokAdmin });
    ok('DNS 一键检测接口（A/MX/SPF/DKIM/DMARC/PTR/SMTP监听）',
      chk.status === 200 && Array.isArray(chk.json.results) && chk.json.results.length >= 7 && chk.json.results.some(r => r.name.includes('SMTP')),
      JSON.stringify(chk.json.results?.map(r => `${r.name}:${r.ok ? 'ok' : 'miss'}`)));
    const aliasRes = await api('POST', '/api/admin/aliases', { token: tokAdmin, body: { source: 'info@test-domain.com', destination: 'alice@localhost' } });
    ok('创建别名', aliasRes.status === 200 || aliasRes.status === 409);
    // 别名投递测试（用独立发件域名，避免与前面创建的过滤规则/黑名单相互影响）
    const raw4 = raw.replace('To: alice@localhost', 'To: info@test-domain.com').replace('From: External Sender <news@example-external.com>', 'From: External Sender <news@other-example.org>').replace('Subject: External newsletter test', 'Subject: Alias delivery test');
    try { await sendRawSmtp({ port: SMTP_PORT, from: 'news@other-example.org', to: 'info@test-domain.com', data: raw4 }); } catch {}
    const aliasArrived = await until(async () => {
      const inbox = await api('GET', '/api/messages?folderId=', { token: tokA });
      return inbox.json.messages?.some(m => m.subject === 'Alias delivery test');
    });
    ok('别名转发投递成功', aliasArrived);
    // catch-all
    const catchAll = await api('PATCH', `/api/admin/domains/${domId}`, { token: tokAdmin, body: { catchAll: 'bob@localhost' } });
    ok('设置 Catch-all', catchAll.status === 200);
    const raw5 = raw.replace('To: alice@localhost', 'To: anyone@test-domain.com').replace('news@example-external.com', 'news@other-example.org').replace('External newsletter test', 'Catchall delivery test');
    try { await sendRawSmtp({ port: SMTP_PORT, from: 'news@other-example.org', to: 'anyone@test-domain.com', data: raw5 }); } catch {}
    const catchArrived = await until(async () => {
      const search = await api('GET', '/api/search?q=Catchall', { token: tokB });
      return search.json.messages?.some(m => m.subject === 'Catchall delivery test');
    }, 10000);
    ok('Catch-all 投递成功', catchArrived);
    const gbl = await api('POST', '/api/admin/blacklist', { token: tokAdmin, body: { pattern: 'spam-source.example' } });
    ok('全局黑名单', gbl.status === 200);
    const auditLogs = await api('GET', '/api/admin/audit?page=1', { token: tokAdmin });
    ok('审计日志', auditLogs.status === 200 && auditLogs.json.logs.length > 0);
    const smtpTest = await api('POST', '/api/admin/smtp-test', { token: tokAdmin, body: { to: 'alice@localhost' } });
    ok('SMTP 测试邮件', smtpTest.status === 200, JSON.stringify(smtpTest.json));
    const backup = await fetch(BASE + '/api/admin/backup', { headers: { Authorization: `Bearer ${tokAdmin}` } });
    ok('数据库备份下载', backup.status === 200);
    const noAccess = await api('GET', '/api/admin/stats', { token: tokB });
    ok('普通用户无权访问管理端(RBAC)', noAccess.status === 403);
  } else {
    console.log('  (跳过管理端测试：未找到管理员凭据)');
  }

  console.log('\n== 15. 忘记密码 / 会话 ==');
  const forgot = await api('POST', '/api/auth/forgot', { body: { address: 'bob@localhost' } });
  ok('忘记密码请求', forgot.status === 200);
  const sysMailArrived = await until(async () => {
    const inbox = await api('GET', '/api/messages?folderId=', { token: tokB });
    return inbox.json.messages?.some(m => m.subject.includes('密码重置'));
  });
  ok('重置链接通过站内信送达', sysMailArrived);
  const sessList = await api('GET', '/api/auth/sessions', { token: tokB });
  ok('会话列表', sessList.status === 200 && sessList.json.sessions.length > 0);
  const pwdChange = await api('POST', '/api/auth/password', { token: tokB, body: { current: pw, next: 'NewPass456!' } });
  ok('修改密码', pwdChange.status === 200);
  const relLogin = await api('POST', '/api/auth/login', { body: { address: 'bob@localhost', password: 'NewPass456!' } });
  ok('新密码可登录', relLogin.status === 200);
  await api('POST', '/api/auth/password', { token: relLogin.json.token, body: { current: 'NewPass456!', next: pw } });

  console.log('\n== 16. 语言与语言包 ==');
  // 管理员 token（区块 14 中定义的 tokAdmin 作用域不在此处）
  const credPath16 = path.join(__dirname, '..', 'data', 'admin-credentials.txt');
  const adminPass16 = process.env.ADMIN_PASS || (fs.existsSync(credPath16) ? (fs.readFileSync(credPath16, 'utf8').match(/密码: (.+)/) || [])[1] : null);
  const tokAdmin16 = adminPass16 ? (await api('POST', '/api/auth/login', { body: { address: 'admin@localhost', password: adminPass16 } })).json.token : null;

  const langs0 = await (await fetch(BASE + '/api/langs')).json();
  ok('语言列表 API（内置 zh/en + 8 个可安装包）',
    langs0.length === 10 && langs0.filter(l => l.installed).length === 2 && langs0.some(l => l.code === 'ar' && l.rtl),
    JSON.stringify(langs0.map(l => l.code + (l.installed ? '*' : ''))));
  const builtinGuard = await api('POST', '/api/admin/langs/remove', { token: tokAdmin16, body: { code: 'zh' } });
  ok('内置语言不可移除', builtinGuard.status === 400);
  const noPerm = await api('POST', '/api/admin/langs/install', { token: tokB, body: { code: 'fr' } });
  ok('普通用户不能安装语言包(RBAC)', noPerm.status === 403 || noPerm.status === 401);
  const instFr = await api('POST', '/api/admin/langs/install', { token: tokAdmin16, body: { code: 'fr' } });
  ok('管理端安装语言包 fr', instFr.status === 200, JSON.stringify(instFr.json));
  const langs1 = await (await fetch(BASE + '/api/langs')).json();
  ok('安装后 fr 标记为已安装', langs1.find(l => l.code === 'fr')?.installed === true);
  const frFile = await fetch(BASE + '/locales/fr.json');
  const frJson = await frFile.json();
  ok('fr.json 可访问且词条完整', frFile.status === 200 && frJson.__name === 'Français' && !!frJson['nav.mail']);
  const arFile = await fetch(BASE + '/locales/ar.json');
  ok('ar.json（未安装包）不可作为语言包访问',
    arFile.status === 404 || !(arFile.headers.get('content-type') || '').includes('json'),
    `status=${arFile.status} type=${arFile.headers.get('content-type')}`);
  const rmFr = await api('POST', '/api/admin/langs/remove', { token: tokAdmin16, body: { code: 'fr' } });
  ok('移除语言包 fr', rmFr.status === 200);

  console.log('\n== 17.5 外发队列入队 ==');
  const extSend = await api('POST', '/api/send', { token: tokA, body: { to: 'someone@external-check.com', subject: '外部队列入队测试', text: 'queue test' } });
  ok('发往外部地址立即返回并入队', extSend.status === 200 && (extSend.json.external || []).length === 1, JSON.stringify(extSend.json));
  const queueCheck = await api('GET', '/api/admin/queue', { token: tokAdmin16 });
  ok('外发队列已记录外部收件人', queueCheck.status === 200 && JSON.stringify(queueCheck.json.queue).includes('external-check.com'), JSON.stringify(queueCheck.json.queue?.slice(0, 2)));

  console.log('\n== 17. 官网 / 邮件模板 / AI 配置 ==');
  const site = await fetch(BASE + '/home');
  const siteHtml = await site.text();
  ok('产品官网（/home）', site.status === 200 && siteHtml.includes('进入邮箱') && siteHtml.includes('JOUaaaaa'));
  const appPage = await fetch(BASE + '/app/');
  const appHtml = await appPage.text();
  ok('邮件客户端（/app/）', appPage.status === 200 && appHtml.includes('/js/app.js'));
  const rootPage = await fetch(BASE + '/');
  const rootHtml = await rootPage.text();
  ok('根路径直达邮箱（/）', rootPage.status === 200 && rootHtml.includes('/js/app.js'));
  // 模板 CRUD
  const tplC = await api('POST', '/api/templates', { token: tokA, body: { name: '周报模板', subject: '每周播报', html: '<h1>周报</h1><p>内容</p>' } });
  ok('创建模板', tplC.status === 200 && tplC.json.id, JSON.stringify(tplC.json));
  const tplImp = await api('POST', '/api/templates/import', { token: tokA, body: { name: '导入的新闻模板', html: '<html><title>News Digest</title><body>hello</body></html>' } });
  ok('导入 HTML 模板（自动取 title 为主题）', tplImp.status === 200, JSON.stringify(tplImp.json));
  const tplG = await api('GET', '/api/templates/' + tplC.json.id, { token: tokA });
  ok('读取模板详情', tplG.json.template?.html?.includes('周报'));
  const tplU = await api('PUT', '/api/templates/' + tplC.json.id, { token: tokA, body: { name: '周报模板 v2' } });
  ok('更新模板', tplU.status === 200);
  const tplL = await api('GET', '/api/templates', { token: tokA });
  ok('模板列表（含来源标记）', tplL.json.templates.length >= 2 && tplL.json.templates.every(x => ['manual', 'import', 'ai'].includes(x.source)));
  const tplOther = await api('GET', '/api/templates/' + tplC.json.id, { token: tokB });
  ok('模板按用户隔离', tplOther.status === 404);
  // AI 助手测试（mock OpenAI，见文件顶部 startMockAiServer）
  // AI 配置（先重置为未配置状态）
  const aiBadUrl = await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: 'api.deepseek.com/v1', model: 'x', apiKey: 'k', enabled: true } });
  ok('AI 配置拒绝缺少协议头的接口地址', aiBadUrl.status === 400, JSON.stringify(aiBadUrl.json));
  await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: '', model: '', apiKey: null, enabled: false } });
  const aiNo = await api('POST', '/api/ai/write', { token: tokA, body: { instruction: 'test' } });
  ok('未配置 AI 时给出明确错误', aiNo.status === 400 && /配置/.test(aiNo.json.error || ''), JSON.stringify(aiNo.json));
  // 保存配置：故意传入提供商文档里完整的 .../chat/completions 地址，验证自动规范化
  const aiCfg = await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: FULL_AI_ENDPOINT, model: 'mock-gpt', apiKey: MOCK_AI_KEY, enabled: true } });
  const aiCfgConf = aiCfg.json.config || {};
  ok('保存 AI 配置：完整 .../chat/completions 地址自动规范化',
    aiCfg.status === 200 && aiCfgConf.baseUrl === MOCK_AI_BASE && !String(aiCfgConf.baseUrl).includes('/chat/completions') && aiCfgConf.endpoint === FULL_AI_ENDPOINT,
    JSON.stringify(aiCfgConf));
  ok('保存 AI 配置：密钥打码返回且不泄露明文',
    /sk-m\*+cdef/.test(aiCfgConf.apiKeyMasked || '') && !JSON.stringify(aiCfg).includes(MOCK_AI_KEY),
    JSON.stringify(aiCfgConf));
  const aiGet = await api('GET', '/api/ai/config', { token: tokA });
  const aiGetConf = aiGet.json.config || {};
  ok('读取 AI 配置：hasKey/enabled/endpoint 正确且不泄露明文密钥',
    aiGet.status === 200 && aiGetConf.hasKey === true && aiGetConf.enabled === true && aiGetConf.endpoint === FULL_AI_ENDPOINT && !JSON.stringify(aiGet).includes(MOCK_AI_KEY),
    JSON.stringify(aiGetConf));
  // 连通性测试：验证真实请求形状（Bearer / 单层 /v1/chat/completions / stream:false）
  const reqBeforeTest = mockAi.state.requests.length;
  const aiTestResp = await api('POST', '/api/ai/test', { token: tokA });
  const testReq = mockAi.state.requests[reqBeforeTest];
  ok('AI 连通性测试成功（reply/endpoint/model/latency）',
    aiTestResp.status === 200 && aiTestResp.json.ok === true && aiTestResp.json.reply === 'OK' && aiTestResp.json.endpoint === FULL_AI_ENDPOINT && aiTestResp.json.model === 'mock-gpt' && typeof aiTestResp.json.latencyMs === 'number',
    JSON.stringify(aiTestResp.json));
  ok('OpenAI 请求格式正确（Bearer + 单层 /v1/chat/completions + stream:false）',
    testReq?.method === 'POST' && testReq.url === '/v1/chat/completions' && testReq.auth === `Bearer ${MOCK_AI_KEY}` &&
    testReq.body?.stream === false && testReq.body?.model === 'mock-gpt' && Array.isArray(testReq.body?.messages) && testReq.body?.max_tokens === 256,
    JSON.stringify({ url: testReq?.url, auth: testReq?.auth, body: testReq?.body }));
  // 对话（默认不带 max_tokens，避免推理模型报错）
  const reqBeforeChat = mockAi.state.requests.length;
  const aiChat = await api('POST', '/api/ai/chat', { token: tokA, body: { messages: [{ role: 'user', content: 'hello' }] } });
  const chatReq = mockAi.state.requests[reqBeforeChat];
  ok('AI 对话接口（默认不发送 max_tokens）', aiChat.status === 200 && aiChat.json.reply === 'OK' && chatReq?.body?.max_tokens === undefined, JSON.stringify({ reply: aiChat.json.reply, body: chatReq?.body }));
  // 结构化任务
  const aiWrite = await api('POST', '/api/ai/write', { token: tokA, body: { instruction: '写一封会议通知' } });
  ok('AI 帮写邮件（返回 subject/body_html）', aiWrite.status === 200 && aiWrite.json.subject === 'AI 主题' && /AI 正文/.test(aiWrite.json.body_html || ''), JSON.stringify(aiWrite.json));
  ok('结构化任务使用 JSON 模式（response_format）', mockAi.state.lastRequest?.body?.response_format?.type === 'json_object', JSON.stringify(mockAi.state.lastRequest?.body));
  const aiTr = await api('POST', '/api/ai/translate', { token: tokA, body: { text: 'hello', targetLang: 'zh' } });
  ok('AI 翻译邮件', aiTr.status === 200 && aiTr.json.translated === '这是译文内容', JSON.stringify(aiTr.json));
  const aiAn = await api('POST', '/api/ai/analyze', { token: tokA, body: { subject: '测试主题', text: '这是一封测试邮件正文' } });
  ok('AI 分析邮件（summary/key_points/sentiment）',
    aiAn.status === 200 && !!aiAn.json.summary && Array.isArray(aiAn.json.key_points) && typeof aiAn.json.sentiment === 'string',
    JSON.stringify(aiAn.json));
  const aiTpl = await api('POST', '/api/ai/template', { token: tokA, body: { description: '产品周报模板' } });
  ok('AI 生成邮件模板（返回 HTML）', aiTpl.status === 200 && /<html/i.test(aiTpl.json.html || '') && aiTpl.json.name === 'AI 模板', JSON.stringify(aiTpl.json).slice(0, 200));
  // 模型列表代理
  const aiModels = await api('GET', '/api/ai/models', { token: tokA });
  ok('AI 模型列表（/models 代理）', aiModels.status === 200 && aiModels.json.models?.includes('mock-gpt') && aiModels.json.models?.includes('mock-reasoner'), JSON.stringify(aiModels.json));
  // enabled 语义：关闭后生成类接口 403，/ai/test 仍可用；留空 key 保留
  const aiDisable = await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: MOCK_AI_BASE, model: 'mock-gpt', apiKey: '', enabled: false } });
  ok('留空 API Key 保留原密钥、可单独关闭启用', aiDisable.status === 200 && aiDisable.json.config.hasKey === true && aiDisable.json.config.enabled === false, JSON.stringify(aiDisable.json.config));
  const aiDisabledChat = await api('POST', '/api/ai/chat', { token: tokA, body: { messages: [{ role: 'user', content: 'hi' }] } });
  ok('AI 未启用时生成接口返回 403 AI_DISABLED（含操作指引）',
    aiDisabledChat.status === 403 && aiDisabledChat.json.code === 'AI_DISABLED' && /启用/.test(aiDisabledChat.json.error || ''),
    JSON.stringify(aiDisabledChat.json));
  const aiTestDisabled = await api('POST', '/api/ai/test', { token: tokA });
  ok('未启用时仍可测试连接（便于排查）', aiTestDisabled.status === 200 && aiTestDisabled.json.ok === true, JSON.stringify(aiTestDisabled.json));
  const aiEnable = await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: MOCK_AI_BASE, model: 'mock-gpt', apiKey: '', enabled: true } });
  ok('重新启用 AI 配置', aiEnable.status === 200 && aiEnable.json.config.enabled === true, JSON.stringify(aiEnable.json.config));
  // apiKey:null 清除密钥
  const aiClear = await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: MOCK_AI_BASE, model: 'mock-gpt', apiKey: null, enabled: true } });
  ok('apiKey:null 清除已保存密钥', aiClear.status === 200 && aiClear.json.config.hasKey === false, JSON.stringify(aiClear.json.config));
  const aiClearedChat = await api('POST', '/api/ai/chat', { token: tokA, body: { messages: [{ role: 'user', content: 'hi' }] } });
  ok('清除 Key 后调用提示缺少 API Key', aiClearedChat.status === 400 && /API Key/.test(aiClearedChat.json.error || ''), JSON.stringify(aiClearedChat.json));
  // 自适应重试：上游拒绝 max_tokens → 自动改用 max_completion_tokens
  await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: MOCK_AI_BASE, model: 'retry-model', apiKey: MOCK_AI_KEY, enabled: true } });
  const reqBeforeRetry = mockAi.state.requests.length;
  const aiRetry = await api('POST', '/api/ai/test', { token: tokA });
  const retryReqs = mockAi.state.requests.slice(reqBeforeRetry);
  ok('不支持 max_tokens 时自适应改用 max_completion_tokens',
    aiRetry.status === 200 && aiRetry.json.ok === true && retryReqs.length === 2 &&
    retryReqs[0].body?.max_tokens === 256 && retryReqs[1].body?.max_completion_tokens === 256 && retryReqs[1].body?.max_tokens === undefined,
    JSON.stringify({ retry: aiRetry.status, bodies: retryReqs.map(r => r.body) }));
  // 推理模型只返回 reasoning_content 时不静默失败，给出可操作错误
  await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: MOCK_AI_BASE, model: 'thinking-model', apiKey: '', enabled: true } });
  const aiThinking = await api('POST', '/api/ai/chat', { token: tokA, body: { messages: [{ role: 'user', content: 'hi' }] } });
  ok('推理模型仅返回 reasoning_content 时给出明确错误',
    aiThinking.status === 502 && /reasoning|推理/.test(aiThinking.json.error || ''),
    JSON.stringify(aiThinking.json).slice(0, 200));

  console.log('\n== 18. 扩展 AI 使用场景 ==');
  await api('PUT', '/api/ai/config', { token: tokA, body: { baseUrl: MOCK_AI_BASE, model: 'mock-gpt', apiKey: MOCK_AI_KEY, enabled: true } });
  const aiRewrite = await api('POST', '/api/ai/rewrite', { token: tokA, body: { text: '明天开会请准时', action: 'polish', tone: 'professional' } });
  ok('AI 润色/改写 (/ai/rewrite)', aiRewrite.status === 200 && /润色/.test(aiRewrite.json.body_html || '') && Array.isArray(aiRewrite.json.notes), JSON.stringify(aiRewrite.json));
  const aiSubjects = await api('POST', '/api/ai/subjects', { token: tokA, body: { text: '这是关于季度目标和项目复盘的会议通知。' } });
  ok('AI 建议主题 (/ai/subjects)', aiSubjects.status === 200 && aiSubjects.json.subjects?.length >= 2, JSON.stringify(aiSubjects.json));
  const aiSmart = await api('POST', '/api/ai/smart-replies', { token: tokA, body: { subject: '项目进度', text: '请问本周五能否完成交付？', from: 'bob@localhost' } });
  ok('AI 快捷回复建议 (/ai/smart-replies)', aiSmart.status === 200 && aiSmart.json.replies?.length >= 2, JSON.stringify(aiSmart.json));
  const aiEv = await api('POST', '/api/ai/extract-event', { token: tokA, body: { subject: '产品评审会', text: '本周五上午 10:00 在会议室 A 开会' } });
  ok('AI 提取日程 (/ai/extract-event)', aiEv.status === 200 && aiEv.json.found === true && !!aiEv.json.start, JSON.stringify(aiEv.json));
  const aiAsk = await api('POST', '/api/ai/ask', { token: tokA, body: { subject: '合同', text: '截止日期为本周五下午 5 点。', question: '截止日期是什么？' } });
  ok('AI 邮件问答 (/ai/ask)', aiAsk.status === 200 && /周五/.test(aiAsk.json.answer || ''), JSON.stringify(aiAsk.json));
  const aiSec = await api('POST', '/api/ai/security-check', { token: tokA, body: { subject: '通知', text: '常规周报', from: 'bob@localhost' } });
  ok('AI 安全与钓鱼检测 (/ai/security-check)', aiSec.status === 200 && ['low', 'medium', 'high'].includes(aiSec.json.risk), JSON.stringify(aiSec.json));
  const aiDigest = await api('POST', '/api/ai/digest', { token: tokA, body: {} });
  ok('AI 收件箱简报 (/ai/digest)', aiDigest.status === 200 && !!aiDigest.json.overview && aiDigest.json.count > 0, JSON.stringify(aiDigest.json));
  const aiFilter = await api('POST', '/api/ai/filter-rule', { token: tokA, body: { description: '把来自 github.com 的通知自动标为已读' } });
  ok('AI 自然语言过滤规则 (/ai/filter-rule)', aiFilter.status === 200 && aiFilter.json.rule?.value === 'github.com' && aiFilter.json.rule?.action === 'mark_read', JSON.stringify(aiFilter.json));

  console.log('\n== 19. 定时发送优化管理 ==');
  const future1 = Date.now() + 3600_000;
  const future2 = Date.now() + 7200_000;
  const scCreate = await api('POST', '/api/send', {
    token: tokA,
    body: { to: 'bob@localhost', subject: '可管理定时邮件', text: '待修改定时', scheduledAt: future1 },
  });
  ok('创建定时邮件', scCreate.status === 200 && scCreate.json.scheduled === true && !!scCreate.json.draftId, JSON.stringify(scCreate.json));
  // 自动保存草稿（不传 scheduledAt）不应清空定时时间
  const scAutosave = await api('PUT', `/api/drafts/${scCreate.json.draftId}`, {
    token: tokA,
    body: { to: 'bob@localhost', subject: '可管理定时邮件(已编辑)', text: '编辑后的正文' },
  });
  ok('草稿自动保存保留原有 scheduled_at', scAutosave.status === 200);
  const scList = await api('GET', '/api/scheduled', { token: tokA });
  const scItem = scList.json.messages?.find(m => m.id === scCreate.json.draftId);
  ok('定时发送列表 (/api/scheduled) 包含该邮件且保留定时时间', scList.status === 200 && scItem && Math.abs(scItem.scheduled_at - future1) < 2000, JSON.stringify(scItem));
  const scResched = await api('PATCH', `/api/scheduled/${scCreate.json.draftId}`, { token: tokA, body: { scheduledAt: future2 } });
  ok('修改定时发送时间', scResched.status === 200 && Math.abs(scResched.json.scheduledAt - future2) < 2000);
  const scSendNow = await api('POST', `/api/scheduled/${scCreate.json.draftId}/send-now`, { token: tokA });
  ok('立即发送定时邮件 (/send-now)', scSendNow.status === 200 && !!scSendNow.json.sentId, JSON.stringify(scSendNow.json));
  // 再建一封测试取消定时
  const scCreate2 = await api('POST', '/api/send', {
    token: tokA,
    body: { to: 'bob@localhost', subject: '取消定时测试', text: '即将取消', scheduledAt: future1 },
  });
  const scCancel = await api('PATCH', `/api/scheduled/${scCreate2.json.draftId}`, { token: tokA, body: { cancel: true } });
  const scListAfter = await api('GET', '/api/scheduled', { token: tokA });
  ok('取消定时转回草稿箱', scCancel.status === 200 && scCancel.json.cancelled === true && !scListAfter.json.messages?.some(m => m.id === scCreate2.json.draftId));

  console.log('\n== 20. 邮箱订阅管理（Gmail 风格） ==');
  const subRaw = [
    'From: Digest Weekly <newsletter@digest-demo.org>',
    'To: alice@localhost',
    'Subject: Weekly Product Digest #42',
    'Message-ID: <digest-42@digest-demo.org>',
    'List-Id: <weekly.digest-demo.org>',
    'List-Unsubscribe: <https://digest-demo.org/unsub?u=alice>, <mailto:unsub@digest-demo.org?subject=unsubscribe>',
    'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
    'Date: ' + new Date().toUTCString(),
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=UTF-8',
    '',
    '<p>Welcome to this week digest! <a href="https://digest-demo.org/unsub">Unsubscribe</a></p>',
  ].join('\r\n');
  let subMxOk = true;
  try { await sendRawSmtp({ port: SMTP_PORT, from: 'newsletter@digest-demo.org', to: 'alice@localhost', data: subRaw }); }
  catch (e) { subMxOk = false; console.log('  订阅邮件投递失败:', e.message); }
  ok('投递带 List-Unsubscribe 头的订阅邮件', subMxOk);
  const subDetected = await until(async () => {
    const r = await api('GET', '/api/subscriptions?filter=active', { token: tokA });
    return r.json.subscriptions?.some(s => s.senderAddr === 'newsletter@digest-demo.org');
  }, 8000);
  ok('订阅管理自动识别发件人与退订方式', subDetected);
  const subsRes = await api('GET', '/api/subscriptions?filter=active', { token: tokA });
  const demoSub = subsRes.json.subscriptions?.find(s => s.senderAddr === 'newsletter@digest-demo.org');
  ok('正确解析 List-Unsubscribe 与 One-Click', !!demoSub?.unsubscribe?.httpUrl && demoSub?.unsubscribe?.oneClick === true, JSON.stringify(demoSub));
  const doUnsub = await api('POST', '/api/subscriptions/unsubscribe', {
    token: tokA,
    body: { senderAddr: 'newsletter@digest-demo.org', blockFuture: true, futureAction: 'trash', deleteExisting: false },
  });
  ok('执行退订并写入本地过滤规则', doUnsub.status === 200 && doUnsub.json.ok === true, JSON.stringify(doUnsub.json));
  const subsUnsubList = await api('GET', '/api/subscriptions?filter=unsubscribed', { token: tokA });
  ok('退订后出现在已退订列表', subsUnsubList.json.subscriptions?.some(s => s.senderAddr === 'newsletter@digest-demo.org'));
  const doResub = await api('POST', '/api/subscriptions/resubscribe', { token: tokA, body: { senderAddr: 'newsletter@digest-demo.org' } });
  ok('恢复订阅 (/resubscribe)', doResub.status === 200 && doResub.json.ok === true);
  const doPurge = await api('POST', '/api/subscriptions/purge', { token: tokA, body: { senderAddr: 'newsletter@digest-demo.org' } });
  ok('批量清理订阅历史邮件 (/purge)', doPurge.status === 200 && doPurge.json.moved >= 1, JSON.stringify(doPurge.json));

  console.log('\n== 21. 管理员全局 AI 配置、用户覆盖权限与 AI 智能反垃圾 ==');
  if (!tokAdmin16) {
    console.log('  (跳过：未获取管理员 token)');
  } else {
    const ADMIN_AI_KEY = 'sk-admin-global-secret-999999999';
    const noAdminAi = await api('GET', '/api/admin/ai/config', { token: tokB });
    ok('普通用户禁止访问管理员全局 AI 配置 (403)', noAdminAi.status === 403);

    const setGlobalAi = await api('PUT', '/api/admin/ai/config', {
      token: tokAdmin16,
      body: {
        baseUrl: MOCK_AI_BASE,
        model: 'mock-global-gpt',
        apiKey: ADMIN_AI_KEY,
        enabled: true,
        antispamEnabled: true,
        antispamMode: 'balanced',
        antispamSkipTrusted: true,
        antispamTimeoutMs: 8000,
      },
    });
    ok('管理员保存全局 AI 与反垃圾配置', setGlobalAi.status === 200 && setGlobalAi.json.config?.enabled === true && setGlobalAi.json.config?.antispamEnabled === true, JSON.stringify(setGlobalAi.json));

    const testGlobalAi = await api('POST', '/api/admin/ai/test', { token: tokAdmin16 });
    ok('管理员全局 AI 连通性测试', testGlobalAi.status === 200 && testGlobalAi.json.ok === true && testGlobalAi.json.model === 'mock-global-gpt', JSON.stringify(testGlobalAi.json));

    const globalModels = await api('GET', '/api/admin/ai/models', { token: tokAdmin16 });
    ok('管理员拉取全局 AI 模型列表', globalModels.status === 200 && Array.isArray(globalModels.json.models) && globalModels.json.models.includes('mock-gpt'));

    // 普通用户 bob 默认沿用管理员全局配置，且不能泄露管理员密钥或接口地址
    const bobAiCfg = await api('GET', '/api/ai/config', { token: tokB });
    const bobCfgText = JSON.stringify(bobAiCfg.json);
    ok('普通用户默认沿用管理员全局配置且不泄露管理员密钥/地址',
      bobAiCfg.status === 200
      && bobAiCfg.json.config?.mode === 'global'
      && bobAiCfg.json.config?.effectiveSource === 'global'
      && bobAiCfg.json.config?.effectiveReady === true
      && bobAiCfg.json.config?.effectiveModel === 'mock-global-gpt'
      && !bobCfgText.includes(ADMIN_AI_KEY)
      && !bobCfgText.includes('sk-admin')
      && !bobCfgText.includes(MOCK_AI_BASE),
      bobCfgText);

    const bobChat = await api('POST', '/api/ai/chat', { token: tokB, body: { messages: [{ role: 'user', content: 'hi global' }] } });
    ok('普通用户直接使用管理员全局 AI 对话成功',
      bobChat.status === 200 && bobChat.json.reply === 'OK'
      && mockAi.state.lastRequest?.auth === `Bearer ${ADMIN_AI_KEY}`
      && mockAi.state.lastRequest?.body?.model === 'mock-global-gpt',
      JSON.stringify({ status: bobChat.status, lastReq: mockAi.state.lastRequest }));

    const bobTest = await api('POST', '/api/ai/test', { token: tokB });
    ok('普通用户测试全局 AI 连接且隐藏内部端点', bobTest.status === 200 && bobTest.json.source === 'global' && !String(bobTest.json.endpoint).includes('127.0.0.1'), JSON.stringify(bobTest.json));

    // 用户 alice 保留个人自定义 API 覆盖权利，可自由在 custom / global 间切换
    const aliceKeepCustom = await api('POST', '/api/ai/chat', { token: tokA, body: { messages: [{ role: 'user', content: 'hi custom' }] } });
    ok('已配置个人 API 的用户继续优先使用自己的密钥',
      aliceKeepCustom.status === 200 && mockAi.state.lastRequest?.auth === `Bearer ${MOCK_AI_KEY}`,
      mockAi.state.lastRequest?.auth);

    const aliceToGlobal = await api('PUT', '/api/ai/config', { token: tokA, body: { mode: 'global' } });
    const aliceChatGlobal = await api('POST', '/api/ai/chat', { token: tokA, body: { messages: [{ role: 'user', content: 'switch global' }] } });
    ok('用户切换为沿用管理员配置后改用全局密钥',
      aliceToGlobal.status === 200 && aliceChatGlobal.status === 200 && mockAi.state.lastRequest?.auth === `Bearer ${ADMIN_AI_KEY}`);

    const aliceBackCustom = await api('PUT', '/api/ai/config', { token: tokA, body: { mode: 'custom' } });
    const aliceChatCustom2 = await api('POST', '/api/ai/chat', { token: tokA, body: { messages: [{ role: 'user', content: 'back custom' }] } });
    ok('用户切回自定义模式仍保留原个人密钥',
      aliceBackCustom.status === 200 && aliceChatCustom2.status === 200 && mockAi.state.lastRequest?.auth === `Bearer ${MOCK_AI_KEY}`);

    // 管理员在线测试 AI 反垃圾沙盒
    const spamSandbox = await api('POST', '/api/admin/ai/antispam-test', {
      token: tokAdmin16,
      body: { from: 'alert@paypa1-verify.xyz', subject: '【紧急】账号异常即将冻结', text: '请立即点击 http://paypa1-verify.xyz 验证密码' },
    });
    ok('管理员在线测试 AI 反垃圾识别钓鱼邮件',
      spamSandbox.status === 200 && spamSandbox.json.result?.verdict === 'phishing' && spamSandbox.json.result?.scoreDelta >= 5,
      JSON.stringify(spamSandbox.json));

    // 入站 MX 钓鱼邮件（不触发关键词规则，仅靠 AI 反垃圾拦入垃圾邮件箱）
    const phishRaw = [
      'From: Account Notice <alert@phish-demo.example>',
      'To: bob@localhost',
      'Subject: 账号异常核验提醒',
      'Message-ID: <phish-ai-1@phish-demo.example>',
      'Date: ' + new Date().toUTCString(),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      '您好，检测到账号异常，请尽快前往 paypa1-check.example 核对资料。',
    ].join('\r\n');
    await sendRawSmtp({ port: SMTP_PORT, from: 'alert@phish-demo.example', to: 'bob@localhost', data: phishRaw });
    const bobFolders = (await api('GET', '/api/folders', { token: tokB })).json.folders || [];
    const bobJunkId = bobFolders.find(f => f.type === 'junk')?.id;
    const bobInboxId = bobFolders.find(f => f.type === 'inbox')?.id;
    let phishMsg = null;
    await until(async () => {
      const jl = await api('GET', `/api/messages?folderId=${bobJunkId}`, { token: tokB });
      phishMsg = (jl.json.messages || []).find(m => m.subject === '账号异常核验提醒');
      return !!phishMsg;
    }, 8000);
    ok('AI 反垃圾成功将入站钓鱼邮件拦入垃圾邮件并记录理由',
      !!phishMsg && String(phishMsg.spam_reason).startsWith('ai:') && String(phishMsg.ai_spam_info).includes('"verdict":"phishing"'),
      JSON.stringify(phishMsg));

    const aiAdminAfter = await api('GET', '/api/admin/ai/config', { token: tokAdmin16 });
    ok('管理后台统计正确记录 AI 扫描/拦截/钓鱼数',
      aiAdminAfter.json.stats?.scanned >= 1 && aiAdminAfter.json.stats?.flagged >= 1 && aiAdminAfter.json.stats?.phishing >= 1,
      JSON.stringify(aiAdminAfter.json.stats));

    // 用户关闭个人 AI 反垃圾开关后，同类邮件绕过 AI 加分进入收件箱
    const optOut = await api('PUT', '/api/antispam', { token: tokB, body: { aiSpamEnabled: false } });
    const asInfo = await api('GET', '/api/antispam', { token: tokB });
    ok('用户可单独关闭个人 AI 智能反垃圾', optOut.status === 200 && asInfo.json.aiSpamEnabled === false && asInfo.json.globalAiAntispam === true);

    const phishRaw2 = [
      'From: Account Notice <alert2@phish-demo.example>',
      'To: bob@localhost',
      'Subject: 账号异常核验提醒二',
      'Message-ID: <phish-ai-2@phish-demo.example>',
      'Date: ' + new Date().toUTCString(),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      '您好，检测到账号异常，请尽快前往 paypa1-check.example 核对资料。',
    ].join('\r\n');
    await sendRawSmtp({ port: SMTP_PORT, from: 'alert2@phish-demo.example', to: 'bob@localhost', data: phishRaw2 });
    const inInboxAfterOptOut = await until(async () => {
      const il = await api('GET', `/api/messages?folderId=${bobInboxId}`, { token: tokB });
      return (il.json.messages || []).some(m => m.subject === '账号异常核验提醒二');
    }, 8000);
    ok('关闭个人 AI 反垃圾后不叠加 AI 分数（正常进入收件箱）', inInboxAfterOptOut);
    await api('PUT', '/api/antispam', { token: tokB, body: { aiSpamEnabled: true } });

    // AI 上游故障时自动降级放行（Fail-open），绝不丢失入站邮件
    const failOpenRaw = [
      'From: Partner <partner@normal-co.example>',
      'To: bob@localhost',
      'Subject: [FAIL_OPEN_TEST] 合同确认',
      'Message-ID: <fail-open-1@normal-co.example>',
      'Date: ' + new Date().toUTCString(),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      '你好，请查收今天的合作确认函。',
    ].join('\r\n');
    await sendRawSmtp({ port: SMTP_PORT, from: 'partner@normal-co.example', to: 'bob@localhost', data: failOpenRaw });
    const failOpenDelivered = await until(async () => {
      const il = await api('GET', `/api/messages?folderId=${bobInboxId}`, { token: tokB });
      return (il.json.messages || []).some(m => m.subject === '[FAIL_OPEN_TEST] 合同确认');
    }, 8000);
    ok('AI 服务异常时自动降级放行不丢信 (Fail-Open)', failOpenDelivered);
  }

  console.log('\n' + '='.repeat(50));
  console.log(`结果: ${passed} 通过, ${failed} 失败`);
  if (failures.length) {
    console.log('失败项:');
    failures.forEach(f => console.log('  - ' + f));
    process.exitCode = 1;
  }
}

// ---------------- 启动内进程 Mock AI 服务 + 运行主流程 ----------------
const mockAi = await startMockAiServer();
const MOCK_AI_BASE = `${mockAi.base}/v1`;
const FULL_AI_ENDPOINT = `${MOCK_AI_BASE}/chat/completions`;

main()
  .catch(err => { console.error('测试框架异常:', err); process.exitCode = 1; })
  .finally(() => { mockAi.close().catch(() => {}); });
