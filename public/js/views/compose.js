// 写信窗口：富文本、收件人补全、附件、图片粘贴、定时发送、草稿自动保存（i18n 已接入）
import { API, icon, toast, esc, modal, fmtBytes } from '../api.js';
import { t } from '../i18n.js';
import { aiBar, bindComposeAI } from '../ai-tools.js';
import { sanitizeHtml } from '../mail-content.js';

export function openCompose(opts = {}) {
  const { mode = 'new', msg = null } = opts;
  let draftId = null;
  let creating = null;
  let saveTimer = null;
  let dirty = !!opts.generated;
  let uploads = 0;
  let sending = false;

  let to = '', cc = '', bcc = '', subject = '', html = '', inReplyTo = '', references = '';
  const myAddr = API.user?.address || '';
  const titleMap = { new: 'compose.title', reply: 'compose.title_reply', replyall: 'compose.title_replyall', forward: 'compose.title_forward', forward_attach: 'mail.forward_attach', draft: 'compose.title_draft' };

  if (mode === 'reply' && msg) {
    to = msg.reply_to || msg.from_addr || '';
    subject = /^re:/i.test(msg.subject || '') ? msg.subject : `Re: ${msg.subject || ''}`;
    inReplyTo = msg.message_id || '';
    references = msg.refs || msg.message_id || '';
    html = quoteBlock(msg);
  } else if (mode === 'replyall' && msg) {
    const others = String(msg.to_addrs || '').split(',').map(s => s.trim()).filter(a => a && a !== myAddr);
    to = [msg.reply_to || msg.from_addr, ...others].filter(Boolean).join(', ');
    cc = msg.cc_addrs || '';
    subject = /^re:/i.test(msg.subject || '') ? msg.subject : `Re: ${msg.subject || ''}`;
    inReplyTo = msg.message_id || '';
    references = msg.refs || msg.message_id || '';
    html = quoteBlock(msg);
  } else if (mode === 'forward' && msg) {
    to = '';
    subject = /^fwd:/i.test(msg.subject || '') ? msg.subject : `Fwd: ${msg.subject || ''}`;
    html = `<p><br></p><div data-mail-tail="quote"><p>${t('compose.fwd_header')}</p>
      <p><b>${t('compose.fwd_from')}:</b> ${esc(msg.from_addr)}<br><b>${t('compose.fwd_to')}:</b> ${esc(msg.to_addrs)}<br><b>${t('compose.fwd_subject')}:</b> ${esc(msg.subject)}<br><b>${t('compose.fwd_date')}:</b> ${new Date(msg.delivered_at).toLocaleString()}</p>
      <blockquote>${quotedBody(msg)}</blockquote></div>`;
  } else if (mode === 'forward_attach' && msg) {
    to = '';
    subject = /^fwd:/i.test(msg.subject || '') ? msg.subject : `Fwd: ${msg.subject || ''}`;
    html = `<p><br></p>`;
  } else if (mode === 'draft' && msg) {
    draftId = msg.id;
    to = msg.to_addrs || ''; cc = msg.cc_addrs || ''; bcc = msg.bcc_addrs || '';
    subject = msg.subject || ''; html = sanitizeHtml(msg.body_html || esc(msg.body_text).replace(/\n/g, '<br>'), { draft: true });
  } else if (mode === 'to') {
    to = opts.address || '';
  }

  const signature = API.user?.signature || '';
  if (mode === 'new' && signature) html = `<p><br></p><p data-mail-tail="signature">${esc(signature).replace(/\n/g, '<br>')}</p>`;
  if (opts.generated) html = opts.generated + html;

  const { mask, close, el } = modal({
    title: t(titleMap[mode] || 'compose.title'),
    wide: true,
    body: `
      <div class="compose-head">
        <div class="row"><label>${t('compose.to')}</label><div class="chip-wrap" data-field="to"><input class="input" data-input="to" placeholder="${t('compose.to_ph')}" value="${esc(to)}"></div><button class="btn btn-sm btn-ghost" data-toggle="cc" type="button">${t('compose.cc')}</button><button class="btn btn-sm btn-ghost" data-toggle="bcc" type="button">${t('compose.bcc')}</button></div>
        <div class="row" data-row="cc" style="display:${cc ? 'flex' : 'none'}"><label>${t('compose.cc')}</label><div class="chip-wrap" data-field="cc"><input class="input" data-input="cc" value="${esc(cc)}"></div></div>
        <div class="row" data-row="bcc" style="display:${bcc ? 'flex' : 'none'}"><label>${t('compose.bcc')}</label><div class="chip-wrap" data-field="bcc"><input class="input" data-input="bcc" value="${esc(bcc)}"></div></div>
        <div class="row"><label>${t('compose.subject')}</label><input class="input" data-subject placeholder="${t('compose.subject_ph')}" value="${esc(subject)}"></div>
      </div>
      ${aiBar(true)}
      <div class="editor-toolbar" id="ed-toolbar"></div>
      <div class="editor-area" contenteditable="true" id="ed-area" data-placeholder="${t('compose.body_ph')}">${html || '<p><br></p>'}</div>
      <div class="atch-list" id="atch-list" style="padding:0 20px"></div>
      <div class="drop-hint" id="drop-hint">${t('compose.drop')}</div>
      <div class="compose-foot">
        <button class="btn btn-primary" id="c-send" style="min-width:110px">${icon('send')} ${t('compose.send')}</button>
        <button class="btn" id="c-schedule">${icon('clock')} ${t('compose.schedule')}</button>
        <button class="btn" id="c-attach">${icon('paperclip')} ${t('compose.attach')}</button>
        <button class="btn" id="c-tpl">${icon('file')} ${t('tpl.title')}</button>
        <input type="file" id="c-file" multiple style="display:none">
        <span style="flex:1"></span>
        <span id="c-status" style="font-size:12px;color:var(--text-3)"></span>
        <button class="btn btn-ghost" id="c-discard">${t('compose.discard')}</button>
      </div>`,
    onClose: () => { clearInterval(saveTimer); },
  });

  el.style.display = 'flex';
  el.style.flexDirection = 'column';
  el.style.height = 'min(900px, 100dvh)';
  const area = el.querySelector('#ed-area');
  el.classList.add('compose-modal');
  el.addEventListener('input', e => {
    if (!e.target.closest('.ai-tools')) dirty = true;
  });
  buildToolbar(el, area);

  // ---- 收件人 chips + 自动补全 ----
  const chipFields = ['to', 'cc', 'bcc'];
  for (const f of chipFields) {
    const wrap = el.querySelector(`[data-field="${f}"]`);
    const input = wrap.querySelector('input');
    if (input.value.trim()) { const v = input.value.trim(); input.value = ''; v.split(/[,;]+/).forEach(a => a.trim() && addChip(wrap, a)); }
    bindChipField(wrap, input);
  }
  el.querySelectorAll('[data-toggle]').forEach(btn => {
    btn.addEventListener('click', () => {
      const row = el.querySelector(`[data-row="${btn.dataset.toggle}"]`);
      row.style.display = row.style.display === 'none' ? 'flex' : 'none';
    });
  });

  // ---- 附件 ----
  const fileInput = el.querySelector('#c-file');
  el.querySelector('#c-attach').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => { [...fileInput.files].forEach(file => uploadAttachment(file)); fileInput.value = ''; });
  el.querySelector('#drop-hint').addEventListener('dragover', e => e.preventDefault());
  el.querySelector('#drop-hint').addEventListener('drop', (e) => {
    e.preventDefault();
    [...e.dataTransfer.files].forEach(file => uploadAttachment(file));
  });
  area.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const img = items.find(i => i.type.startsWith('image/'));
    if (img) {
      e.preventDefault();
      const file = img.getAsFile();
      uploadAttachment(new File([file], `${t('compose.pasted_img')}-${Date.now()}.png`, { type: file.type })).then(att => {
        if (!att || !area.isConnected) return;
        area.focus();
        document.execCommand('insertHTML', false, `<img src="/api/attachments/${att.id}/inline" alt="${esc(att.filename)}" style="max-width:100%">`);
      });
    }
  });

  // ---- 自动保存 ----
  const status = el.querySelector('#c-status');
  saveTimer = setInterval(async () => {
    if (!dirty || sending) return;
    dirty = false;
    status.textContent = t('compose.saving');
    try { await saveDraft(); status.textContent = t('compose.saved', { time: new Date().toLocaleTimeString() }); }
    catch (e) { dirty = true; status.textContent = t('compose.save_fail', { msg: e.message }); }
  }, 12000);

  // ---- 发送 / 定时 ----
  el.querySelector('#c-send').addEventListener('click', () => doSend());
  el.querySelector('#c-schedule').addEventListener('click', () => {
    const m = modal({
      title: t('compose.schedule'),
      body: `
        <div class="sched-grid">
          <button class="btn sched-opt" data-ts="1h">${icon('clock')} ${t('compose.sched_1h')}</button>
          <button class="btn sched-opt" data-ts="tom8">${icon('clock')} ${t('compose.sched_tom8')}</button>
          <button class="btn sched-opt" data-ts="tom20">${icon('clock')} ${t('compose.sched_tom20')}</button>
          <button class="btn sched-opt" data-ts="mon8">${icon('clock')} ${t('compose.sched_mon8')}</button>
        </div>
        <div class="field" style="margin-top:16px"><label>${t('compose.sched_custom')}</label>
          <input class="input" type="datetime-local" id="sched-custom">
        </div>
        <button class="btn btn-primary" style="width:100%" id="sched-custom-go">${icon('clock')} ${t('compose.sched_confirm')}</button>
        <p style="font-size:12px;color:var(--text-3);margin-top:10px">${t('compose.sched_note')}</p>`,
      footer: `<button class="btn" data-close>${t('contacts.cancel')}</button>`,
    });
    const go = (ts) => {
      if (!ts || ts < Date.now()) return toast(t('compose.sched_invalid'), 'err');
      m.close();
      doSend(ts);
    };
    const calc = (key) => {
      const d = new Date();
      if (key === '1h') return d.getTime() + 3600e3;
      if (key === 'tom8') { d.setDate(d.getDate() + 1); d.setHours(8, 0, 0, 0); return d.getTime(); }
      if (key === 'tom20') { d.setDate(d.getDate() + 1); d.setHours(20, 0, 0, 0); return d.getTime(); }
      if (key === 'mon8') { const day = d.getDay() || 7; d.setDate(d.getDate() + (8 - day)); d.setHours(8, 0, 0, 0); return d.getTime(); }
      return null;
    };
    m.el.querySelectorAll('.sched-opt').forEach(b => b.addEventListener('click', () => go(calc(b.dataset.ts))));
    m.el.querySelector('#sched-custom-go').addEventListener('click', () => {
      const v = m.el.querySelector('#sched-custom').value;
      if (!v) return toast(t('compose.sched_invalid'), 'err');
      go(new Date(v).getTime());
    });
  });
  el.querySelector('#c-discard').addEventListener('click', async () => {
    if (draftId && !confirm(t('compose.discard_confirm'))) return;
    if (draftId) await API.del('/drafts/' + draftId).catch(() => {});
    close();
  });

  // ---- 模板 / AI ----
  const subjectInput = el.querySelector('[data-subject]');
  el.querySelector('#c-tpl').addEventListener('click', () => openTemplatePicker(area, subjectInput));
  bindComposeAI(el, { mode, msg });

  if (draftId) refreshAtts();
  if (Array.isArray(opts.initialFiles) && opts.initialFiles.length) {
    Promise.resolve().then(async () => {
      for (const f of opts.initialFiles) await uploadAttachment(f);
    });
  }

  function collect() {
    const get = f => {
      const wrap = el.querySelector(`[data-field="${f}"]`);
      const pending = wrap.querySelector('input').value.split(/[,;]+/).map(s => s.trim()).filter(Boolean);
      return [...new Set([...wrap.querySelectorAll('.chip')].map(c => c.dataset.addr).concat(pending))];
    };
    return {
      to: get('to').join(','),
      cc: get('cc').join(','),
      bcc: get('bcc').join(','),
      subject: el.querySelector('[data-subject]').value.trim(),
      text: area.innerText.trim(),
      html: area.innerHTML,
      inReplyTo, references,
    };
  }

  // 上传和自动保存共用同一个草稿。并行上传只创建一次。
  async function ensureDraft() {
    if (draftId) return draftId;
    if (!creating) {
      creating = API.post('/drafts', collect()).then(r => draftId = r.draftId)
        .finally(() => { creating = null; });
    }
    return creating;
  }

  async function saveDraft() {
    if (!creating && !draftId) return ensureDraft();
    const id = await ensureDraft();
    await API.put('/drafts/' + id, collect());
    return id;
  }

  function updateActions() {
    for (const name of ['send', 'schedule', 'discard']) el.querySelector('#c-' + name).disabled = sending || uploads > 0;
  }

  async function uploadAttachment(file) {
    uploads++;
    updateActions();
    status.textContent = t('compose.uploading', { name: file.name });
    try {
      const query = new URLSearchParams({
        draftId: await ensureDraft(), filename: file.name,
        contentType: file.type || 'application/octet-stream',
      });
      const res = await fetch('/api/attachments?' + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Authorization: 'Bearer ' + API.token },
        body: file,
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || 'HTTP ' + res.status);
      return result;
    } catch (e) { toast(e.message, 'err'); }
    finally {
      uploads--;
      if (!uploads) {
        status.textContent = '';
        await refreshAtts();
      }
      updateActions();
    }
  }

  async function refreshAtts() {
    const mid = draftId;
    if (!mid) return renderAtts([]);
    try {
      const r = await API.get(`/messages/${mid}?peek=1`);
      renderAtts(r.message.attachments || []);
    } catch {}
  }

  function renderAtts(list) {
    el.querySelector('#atch-list').innerHTML = list.filter(a => !a.is_inline).map(a => `
      <div class="atch-item">${icon('file')}
        <div class="meta"><div class="n">${esc(a.filename)}</div><div class="s">${fmtBytes(a.size)}</div></div>
        <button class="btn btn-icon btn-ghost" data-delatt="${a.id}" title="${t('mail.delete')}">${icon('x')}</button>
      </div>`).join('');
    el.querySelectorAll('[data-delatt]').forEach(b => b.addEventListener('click', async () => {
      await API.del('/attachments/' + b.dataset.delatt);
      refreshAtts();
    }));
  }

  async function doSend(scheduledAt = null) {
    const data = collect();
    if (!data.to && !data.cc && !data.bcc) return toast(t('compose.need_rcpt'), 'err');
    if (sending || uploads) return;
    sending = true;
    updateActions();
    try {
      await saveDraft();
      const r = await API.post('/send', {
        ...data,
        draftId,
        scheduledAt: scheduledAt || undefined,
      });
      clearInterval(saveTimer);
      close();
      if (r.scheduled) toast(t('compose.scheduled_ok', { time: new Date(parseInt(data.scheduledAt || scheduledAt)).toLocaleString() }), 'ok');
      else if (r.error) toast(r.error, 'err');
      else toast(r.external?.length ? t('compose.sent_queued') : t('compose.sent'), 'ok');
      document.dispatchEvent(new CustomEvent('mail:refresh'));
    } catch (e) { toast(e.message, 'err'); sending = false; updateActions(); }
  }
}

// ---------- 模板选择器 ----------
async function openTemplatePicker(area, subjectInput) {
  let list = [];
  try { list = (await API.get('/templates')).templates; } catch (e) { return toast(e.message, 'err'); }
  const m = modal({
    title: t('tpl.title'),
    wide: true,
    body: list.length ? `
      <div class="table-wrap"><table class="table">
        <thead><tr><th>${t('tpl.name')}</th><th>${t('compose.subject')}</th><th></th></tr></thead>
        <tbody>${list.map(x => `
          <tr>
            <td><b>${esc(x.name)}</b><div style="font-size:11.5px;color:var(--text-3)">${fmtBytes(x.size || 0)}</div></td>
            <td style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.subject || '-')}</td>
            <td style="white-space:nowrap"><button class="btn btn-sm btn-primary" data-tins="${x.id}">${t('tpl.insert')}</button></td>
          </tr>`).join('')}</tbody>
      </table></div>
      <p style="font-size:12px;color:var(--text-3);margin-top:10px">${t('tpl.sub')}</p>`
      : `<div class="empty-state">${icon('file')}<div>${t('tpl.none')}</div><div style="font-size:12px">${t('tpl.sub')}</div></div>`,
    footer: `<button class="btn" data-close>${t('contacts.cancel')}</button>`,
  });
  m.el.querySelectorAll('[data-tins]').forEach(b => b.addEventListener('click', async () => {
    try {
      const tpl = (await API.get('/templates/' + b.dataset.tins)).template;
      area.innerHTML = sanitizeHtml(tpl.html || '<p><br></p>');
      if (!subjectInput.value.trim() && tpl.subject) subjectInput.value = tpl.subject;
      area.dispatchEvent(new Event('input', { bubbles: true }));
      m.close();
      toast(t('tpl.inserted'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }));
}

function addChip(wrap, addr) {
  addr = addr.trim().replace(/[,;]+$/, '');
  if (!addr) return;
  if ([...wrap.querySelectorAll('.chip')].some(c => c.dataset.addr === addr)) return;
  const chip = document.createElement('span');
  chip.className = 'chip';
  chip.dataset.addr = addr;
  chip.innerHTML = `${esc(addr)}<button type="button">×</button>`;
  chip.querySelector('button').addEventListener('click', () => { chip.remove(); wrap.dispatchEvent(new Event('input', { bubbles: true })); });
  wrap.insertBefore(chip, wrap.querySelector('input'));
}

function bindChipField(wrap, input) {
  let acMenu = null;
  const commit = () => {
    if (!input.value.trim()) return;
    input.value.split(/[,;]+/).forEach(a => a.trim() && addChip(wrap, a));
    input.value = '';
    wrap.dispatchEvent(new Event('input', { bubbles: true }));
  };
  input.addEventListener('blur', () => setTimeout(() => { commit(); acMenu?.remove(); }, 180));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commit(); }
    if (e.key === 'Backspace' && !input.value) {
      const chips = wrap.querySelectorAll('.chip');
      if (chips.length) chips[chips.length - 1].querySelector('button').click();
    }
  });
  input.addEventListener('input', async () => {
    const q = input.value.trim();
    acMenu?.remove();
    if (q.length < 1) return;
    try {
      const r = await API.get(`/autocomplete?q=${encodeURIComponent(q)}`);
      if (!r.suggestions?.length) return;
      acMenu = document.createElement('div');
      acMenu.className = 'ac-menu';
      acMenu.innerHTML = r.suggestions.map(s =>
        `<div data-addr="${esc(s.email)}"><b>${esc(s.name || s.email)}</b><span>${esc(s.email)}</span></div>`).join('');
      acMenu.querySelectorAll('[data-addr]').forEach(opt => {
        opt.addEventListener('mousedown', (e) => {
          e.preventDefault();
          addChip(wrap, opt.dataset.addr);
          input.value = '';
          acMenu?.remove();
          wrap.dispatchEvent(new Event('input', { bubbles: true }));
        });
      });
      wrap.appendChild(acMenu);
    } catch {}
  });
}

function quotedBody(msg) {
  return msg.body_html ? sanitizeHtml(msg.body_html, { junk: !!msg.isJunk })
    : `<pre style="white-space:pre-wrap;font-family:inherit">${esc(msg.body_text || '')}</pre>`;
}

function quoteBlock(msg) {
  return `<p><br></p><div data-mail-tail="quote"><p>${t('compose.quote_header')}</p>
    <p><b>${t('compose.fwd_from')}:</b> ${esc(msg.from_name || '')} &lt;${esc(msg.from_addr)}&gt;<br>
    <b>${t('compose.fwd_date')}:</b> ${new Date(msg.delivered_at).toLocaleString()}<br>
    <b>${t('compose.fwd_subject')}:</b> ${esc(msg.subject || '')}</p>
    <blockquote>${quotedBody(msg)}</blockquote></div>`;
}

function buildToolbar(el, area) {
  const bar = el.querySelector('#ed-toolbar');
  bar.innerHTML = `
    <button type="button" data-cmd="undo" title="${t('compose.toolbar_undo')}">↶</button>
    <button type="button" data-cmd="redo" title="${t('compose.toolbar_redo')}">↷</button>
    <span class="sep"></span>
    <select class="ed-select" data-font title="${t('compose.toolbar_font')}">
      <option value="">${t('compose.toolbar_font')}</option>
      <option value="Arial">Arial</option>
      <option value="'Times New Roman',serif">Times</option>
      <option value="Georgia,serif">Georgia</option>
      <option value="'Courier New',monospace">Courier</option>
      <option value="'Microsoft YaHei','PingFang SC',sans-serif">${t('compose.font_yahei')}</option>
      <option value="SimSun,serif">${t('compose.font_simsun')}</option>
      <option value="KaiTi,STKaiti,serif">${t('compose.font_kaiti')}</option>
    </select>
    <select class="ed-select" data-size title="${t('compose.toolbar_size')}">
      <option value="">${t('compose.toolbar_size')}</option>
      <option value="1">①</option><option value="2">②</option><option value="3">③</option>
      <option value="4">④</option><option value="5">⑤</option><option value="6">⑥</option><option value="7">⑦</option>
    </select>
    <button type="button" data-cmd="bold" title="${t('compose.toolbar_bold')}"><b>B</b></button>
    <button type="button" data-cmd="italic" title="${t('compose.toolbar_italic')}"><i>I</i></button>
    <button type="button" data-cmd="underline" title="${t('compose.toolbar_underline')}"><u>U</u></button>
    <button type="button" data-cmd="strikeThrough" title="${t('compose.toolbar_strike')}"><s>S</s></button>
    <span class="sep"></span>
    <button type="button" data-cmd="insertUnorderedList" title="${t('compose.toolbar_ul')}">• 列表</button>
    <button type="button" data-cmd="insertOrderedList" title="${t('compose.toolbar_ol')}">1. 列表</button>
    <button type="button" data-cmd="formatBlock:h3" title="${t('compose.toolbar_h3')}">标题</button>
    <button type="button" data-cmd="formatBlock:blockquote" title="${t('compose.toolbar_quote')}">❝ 引用</button>
    <button type="button" data-cmd="formatBlock:pre" title="${t('compose.toolbar_code')}">⌨ 代码</button>
    <span class="sep"></span>
    <button type="button" data-cmd="justifyLeft" title="${t('compose.align_left')}">⯇</button>
    <button type="button" data-cmd="justifyCenter" title="${t('compose.align_center')}">≡</button>
    <button type="button" data-cmd="justifyRight" title="${t('compose.align_right')}">⯈</button>
    <button type="button" data-cmd="justifyFull" title="${t('compose.align_justify')}">▤</button>
    <span class="sep"></span>
    <button type="button" data-cmd="foreColor" title="${t('compose.toolbar_color')}">🎨 文字色</button>
    <button type="button" data-cmd="hiliteColor" title="${t('compose.toolbar_hilite')}">🖍 底色</button>
    <button type="button" data-cmd="insertHorizontalRule" title="${t('compose.toolbar_hr')}">─ 分隔线</button>
    <button type="button" data-cmd="createLink" title="${t('compose.toolbar_link')}">🔗 链接</button>
    <button type="button" data-cmd="insertImage" title="${t('compose.toolbar_image')}">🖼 图片</button>
    <span class="sep"></span>
    <button type="button" data-cmd="removeFormat" title="${t('compose.toolbar_clear')}">✕ 清除格式</button>`;

  bar.querySelectorAll('[data-cmd]').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', async () => {
      const cmd = btn.dataset.cmd;
      area.focus();
      if (cmd === 'foreColor') {
        const color = prompt(t('compose.color_prompt'), '#e5484d');
        if (color) document.execCommand('foreColor', false, color);
      } else if (cmd === 'hiliteColor') {
        const color = prompt(t('compose.color_prompt'), '#fff3bf');
        if (color) document.execCommand('hiliteColor', false, color);
      } else if (cmd === 'createLink') {
        const url = prompt(t('compose.link_prompt'), 'https://');
        if (url) document.execCommand('createLink', false, url);
      } else if (cmd === 'insertImage') {
        const url = prompt(t('compose.img_url'), 'https://');
        if (url) document.execCommand('insertImage', false, url);
      } else if (cmd.startsWith('formatBlock:')) {
        document.execCommand('formatBlock', false, cmd.split(':')[1]);
      } else {
        document.execCommand(cmd, false, null);
      }
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });
  bar.querySelector('[data-font]').addEventListener('change', (e) => {
    if (!e.target.value) return;
    area.focus();
    document.execCommand('fontName', false, e.target.value);
    area.dispatchEvent(new Event('input', { bubbles: true }));
    e.target.value = '';
  });
  bar.querySelector('[data-size]').addEventListener('change', (e) => {
    if (!e.target.value) return;
    area.focus();
    document.execCommand('fontSize', false, e.target.value);
    area.dispatchEvent(new Event('input', { bubbles: true }));
    e.target.value = '';
  });
}
