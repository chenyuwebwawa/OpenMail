// 写信窗口：富文本、收件人补全、附件、图片粘贴、定时发送、草稿自动保存、移动端免滑动工具栏（i18n 已接入）
import { API, icon, toast, esc, modal, fmtBytes, fmtFull } from '../api.js';
import { t } from '../i18n.js';
import { aiBar, bindComposeAI } from '../ai-tools.js';
import { sanitizeHtml } from '../mail-content.js';

const TEXT_COLORS = ['#1f2740', '#4f6ef7', '#e5484d', '#d97706', '#2f9e6e', '#7c3aed', '#0891b2', '#64748b'];
const HILITE_COLORS = ['transparent', '#fef08a', '#fed7aa', '#fecaca', '#bbf7d0', '#bfdbfe', '#e9d5ff', '#f1f5f9'];

function toLocalDatetimeInput(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtShortPreset(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtCountdown(ts) {
  const diff = ts - Date.now();
  if (diff <= 0) return t('sched.sending_soon');
  const mins = Math.round(diff / 60000);
  if (mins < 1) return t('sched.in_less_min');
  if (mins < 60) return t('sched.in_mins', { m: mins });
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 24) return remM ? t('sched.in_hours_mins', { h: hrs, m: remM }) : t('sched.in_hours', { h: hrs });
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  return remH ? t('sched.in_days_hours', { d: days, h: remH }) : t('sched.in_days', { d: days });
}

function localTimezoneLabel() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const offMin = -new Date().getTimezoneOffset();
    const sign = offMin >= 0 ? '+' : '-';
    const absH = Math.floor(Math.abs(offMin) / 60);
    const absM = Math.abs(offMin) % 60;
    const utc = `UTC${sign}${absH}${absM ? ':' + String(absM).padStart(2, '0') : ''}`;
    return tz ? `${tz} (${utc})` : utc;
  } catch {
    return '';
  }
}

// ---------- 可复用定时发送选择器（写信 + 定时邮件修改共用） ----------
export function openSchedulePicker({ initialTs = null, title, onPick }) {
  const nowTs = Date.now();
  const buildPresets = () => {
    const list = [];
    const d30 = new Date(nowTs + 30 * 60_000);
    list.push({ key: '30m', label: t('compose.sched_30m'), ts: d30.getTime() });

    const d1h = new Date(nowTs + 60 * 60_000);
    list.push({ key: '1h', label: t('compose.sched_1h'), ts: d1h.getTime() });

    const tonight = new Date();
    tonight.setHours(20, 0, 0, 0);
    if (tonight.getTime() > nowTs + 20 * 60_000) {
      list.push({ key: 'tonight', label: t('compose.sched_tonight20'), ts: tonight.getTime() });
    }

    const tom8 = new Date();
    tom8.setDate(tom8.getDate() + 1);
    tom8.setHours(8, 0, 0, 0);
    list.push({ key: 'tom8', label: t('compose.sched_tom8'), ts: tom8.getTime() });

    const tom14 = new Date();
    tom14.setDate(tom14.getDate() + 1);
    tom14.setHours(14, 0, 0, 0);
    list.push({ key: 'tom14', label: t('compose.sched_tom14'), ts: tom14.getTime() });

    const mon8 = new Date();
    const day = mon8.getDay() || 7;
    mon8.setDate(mon8.getDate() + (8 - day));
    mon8.setHours(8, 0, 0, 0);
    list.push({ key: 'mon8', label: t('compose.sched_mon8'), ts: mon8.getTime() });
    return list.slice(0, 6);
  };

  const presets = buildPresets();
  const defaultTs = initialTs && initialTs > nowTs
    ? initialTs
    : Math.ceil((nowTs + 3600_000) / (15 * 60_000)) * (15 * 60_000);
  const tz = localTimezoneLabel();

  const m = modal({
    title: title || t('compose.schedule'),
    body: `
      ${tz ? `<div class="sched-tz">${icon('globe')} <span>${esc(t('sched.timezone', { tz }))}</span></div>` : ''}
      <div class="sched-grid">
        ${presets.map(p => `
          <button type="button" class="btn sched-opt" data-ts="${p.ts}">
            <span class="so-top">${icon('clock')} <b>${esc(p.label)}</b></span>
            <span class="so-time">${esc(fmtShortPreset(p.ts))}</span>
          </button>`).join('')}
      </div>
      <div class="field" style="margin-top:16px">
        <label for="sched-custom">${t('compose.sched_custom')}</label>
        <input class="input" type="datetime-local" id="sched-custom" min="${toLocalDatetimeInput(nowTs + 60_000)}" value="${toLocalDatetimeInput(defaultTs)}">
        <div class="sched-preview" id="sched-preview">${esc(fmtCountdown(defaultTs))}</div>
      </div>
      <button type="button" class="btn btn-primary" style="width:100%" id="sched-custom-go">${icon('schedule')} ${t('compose.sched_confirm')}</button>
      <p class="field-hint" style="margin-top:10px">${t('compose.sched_note')}</p>`,
    footer: `<button class="btn" data-close>${t('contacts.cancel')}</button>`,
  });

  const input = m.el.querySelector('#sched-custom');
  const preview = m.el.querySelector('#sched-preview');
  const updatePreview = () => {
    const ts = new Date(input.value).getTime();
    if (!ts || Number.isNaN(ts) || ts <= Date.now()) {
      preview.textContent = t('compose.sched_invalid');
      preview.style.color = 'var(--danger)';
    } else {
      preview.textContent = `${fmtFull(ts)} · ${fmtCountdown(ts)}`;
      preview.style.color = 'var(--primary)';
    }
  };
  input.addEventListener('input', updatePreview);
  updatePreview();

  const pick = (ts) => {
    if (!ts || Number.isNaN(ts) || ts <= Date.now()) return toast(t('compose.sched_invalid'), 'err');
    m.close();
    onPick(ts);
  };
  m.el.querySelectorAll('.sched-opt').forEach(b => b.addEventListener('click', () => pick(Number(b.dataset.ts))));
  m.el.querySelector('#sched-custom-go').addEventListener('click', () => pick(new Date(input.value).getTime()));
}

export function openCompose(opts = {}) {
  const { mode = 'new', msg = null } = opts;
  let draftId = null;
  let creating = null;
  let saveTimer = null;
  let dirty = !!opts.generated;
  let uploads = 0;
  let sending = false;
  let scheduledAt = null;
  let attCount = 0;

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
    scheduledAt = msg.scheduled_at || null;
    inReplyTo = msg.in_reply_to || '';
    references = msg.refs || '';
    to = msg.to_addrs || ''; cc = msg.cc_addrs || ''; bcc = msg.bcc_addrs || '';
    subject = msg.subject || ''; html = sanitizeHtml(msg.body_html || esc(msg.body_text).replace(/\n/g, '<br>'), { draft: true });
  } else if (mode === 'to') {
    to = opts.address || '';
  }

  const signature = API.user?.signature || '';
  if (mode === 'new' && signature) html = `<p><br></p><p data-mail-tail="signature">${esc(signature).replace(/\n/g, '<br>')}</p>`;
  if (opts.generated) html = opts.generated + html;
  const showCcBccInitially = !!(cc || bcc);

  const { mask, close, el } = modal({
    title: t(titleMap[mode] || 'compose.title'),
    wide: true,
    body: `
      <div class="compose-sched-banner" id="c-sched-banner" ${scheduledAt ? '' : 'hidden'}></div>
      <div class="compose-head">
        <div class="row">
          <label>${t('compose.to')}</label>
          <div class="chip-wrap" data-field="to"><input class="input" data-input="to" placeholder="${t('compose.to_ph')}" value="${esc(to)}"></div>
          <button class="btn btn-sm btn-ghost cc-toggle-btn ${showCcBccInitially ? 'active' : ''}" id="toggle-ccbcc" type="button" title="${t('compose.cc')} / ${t('compose.bcc')}">
            <span>${t('compose.cc')}/${t('compose.bcc')}</span>${icon('chevronDown')}
          </button>
        </div>
        <div class="row" data-row="cc" style="display:${showCcBccInitially ? 'flex' : 'none'}"><label>${t('compose.cc')}</label><div class="chip-wrap" data-field="cc"><input class="input" data-input="cc" placeholder="${t('compose.to_ph')}" value="${esc(cc)}"></div></div>
        <div class="row" data-row="bcc" style="display:${showCcBccInitially ? 'flex' : 'none'}"><label>${t('compose.bcc')}</label><div class="chip-wrap" data-field="bcc"><input class="input" data-input="bcc" placeholder="${t('compose.to_ph')}" value="${esc(bcc)}"></div></div>
        <div class="row subject-row"><label>${t('compose.subject')}</label><input class="input" data-subject placeholder="${t('compose.subject_ph')}" value="${esc(subject)}"></div>
      </div>
      <div class="compose-ai-wrap" id="c-ai-wrap">${aiBar(true)}</div>
      <div class="editor-toolbar-wrap" id="ed-toolbar-wrap"></div>
      <div class="editor-area" contenteditable="true" id="ed-area" data-placeholder="${t('compose.body_ph')}">${html || '<p><br></p>'}</div>
      <div class="atch-list compose-atch-list" id="atch-list"></div>
      <div class="drop-hint" id="drop-hint">${t('compose.drop')}</div>
      <div class="compose-foot">
        <div class="cf-tools">
          <button type="button" class="btn cf-tool-btn" id="c-attach" title="${t('compose.attach')}">${icon('paperclip')}<span class="cf-lbl">${t('compose.attach')}</span><span class="cf-badge" id="c-att-badge" hidden></span></button>
          <button type="button" class="btn cf-tool-btn" id="c-ai-toggle" title="${t('ai.title')}">${icon('sparkles')}<span class="cf-lbl">${t('ai.composer_btn')}</span></button>
          <button type="button" class="btn cf-tool-btn" id="c-tpl" title="${t('tpl.title')}">${icon('file')}<span class="cf-lbl">${t('tpl.title')}</span></button>
          <button type="button" class="btn cf-tool-btn" id="c-schedule" title="${t('compose.schedule')}">${icon('schedule')}<span class="cf-lbl">${t('compose.schedule')}</span></button>
          <button type="button" class="btn btn-ghost cf-tool-btn cf-discard" id="c-discard" title="${t('compose.discard')}">${icon('trash')}<span class="cf-lbl">${t('compose.discard')}</span></button>
        </div>
        <input type="file" id="c-file" multiple style="display:none">
        <span id="c-status" class="cf-status"></span>
        <button type="button" class="btn btn-primary cf-send-btn" id="c-send">${icon('send')} <span>${t('compose.send')}</span></button>
      </div>`,
    onClose: () => { clearInterval(saveTimer); document.removeEventListener('selectionchange', onSelChange); },
  });

  el.style.display = 'flex';
  el.style.flexDirection = 'column';
  el.style.height = 'min(900px, 100dvh)';
  const area = el.querySelector('#ed-area');
  el.classList.add('compose-modal');
  el.addEventListener('input', e => {
    if (!e.target.closest('.ai-tools')) dirty = true;
  });

  // ---- AI 面板展开/折叠（移动端默认折叠，释放编辑区空间） ----
  const aiWrap = el.querySelector('#c-ai-wrap');
  const aiToggleBtn = el.querySelector('#c-ai-toggle');
  const isMobile = window.matchMedia('(max-width: 768px)').matches;
  if (isMobile) aiWrap.classList.add('collapsed');
  const syncAiToggle = () => aiToggleBtn.classList.toggle('active', !aiWrap.classList.contains('collapsed'));
  syncAiToggle();
  aiToggleBtn.addEventListener('click', () => {
    aiWrap.classList.toggle('collapsed');
    syncAiToggle();
    if (!aiWrap.classList.contains('collapsed')) {
      aiWrap.querySelector('.ai-instruction')?.focus();
    }
  });

  // ---- 定时发送顶部状态条 ----
  const schedBanner = el.querySelector('#c-sched-banner');
  function renderSchedBanner() {
    if (!scheduledAt) {
      schedBanner.hidden = true;
      schedBanner.innerHTML = '';
      return;
    }
    schedBanner.hidden = false;
    schedBanner.innerHTML = `
      <span class="csb-info">${icon('schedule')} <span>${esc(t('mail.scheduled', { time: fmtFull(scheduledAt) }))} (${esc(fmtCountdown(scheduledAt))})</span></span>
      <span class="csb-acts">
        <button type="button" class="btn btn-sm" id="csb-change">${t('sched.change_time')}</button>
        <button type="button" class="btn btn-sm btn-ghost" id="csb-cancel">${t('sched.cancel')}</button>
      </span>`;
    schedBanner.querySelector('#csb-change').addEventListener('click', () => {
      openSchedulePicker({
        initialTs: scheduledAt,
        title: t('sched.change_time'),
        onPick: (ts) => { scheduledAt = ts; dirty = true; renderSchedBanner(); saveDraft().then(() => { toast(t('sched.updated'), 'ok'); document.dispatchEvent(new CustomEvent('mail:refresh')); }).catch(e => toast(e.message, 'err')); },
      });
    });
    schedBanner.querySelector('#csb-cancel').addEventListener('click', async () => {
      scheduledAt = null;
      renderSchedBanner();
      if (draftId) {
        try {
          await API.patch(`/scheduled/${draftId}`, { cancel: true });
          toast(t('sched.cancelled'), 'ok');
          document.dispatchEvent(new CustomEvent('mail:refresh'));
        } catch (e) { toast(e.message, 'err'); }
      }
    });
  }
  renderSchedBanner();

  const onSelChange = buildToolbar(el, area);
  document.addEventListener('selectionchange', onSelChange);

  // ---- 收件人 chips + 自动补全 ----
  const chipFields = ['to', 'cc', 'bcc'];
  for (const f of chipFields) {
    const wrap = el.querySelector(`[data-field="${f}"]`);
    const input = wrap.querySelector('input');
    if (input.value.trim()) { const v = input.value.trim(); input.value = ''; v.split(/[,;]+/).forEach(a => a.trim() && addChip(wrap, a)); }
    bindChipField(wrap, input);
  }
  const toggleCcBcc = el.querySelector('#toggle-ccbcc');
  toggleCcBcc.addEventListener('click', () => {
    const ccRow = el.querySelector('[data-row="cc"]');
    const bccRow = el.querySelector('[data-row="bcc"]');
    const open = ccRow.style.display === 'none';
    ccRow.style.display = open ? 'flex' : 'none';
    bccRow.style.display = open ? 'flex' : 'none';
    toggleCcBcc.classList.toggle('active', open);
    if (open) ccRow.querySelector('input')?.focus();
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
    try { await saveDraft(); status.textContent = t('compose.saved', { time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }); }
    catch (e) { dirty = true; status.textContent = t('compose.save_fail', { msg: e.message }); }
  }, 12000);

  // ---- 发送 / 定时 ----
  el.querySelector('#c-send').addEventListener('click', () => doSend());
  el.querySelector('#c-schedule').addEventListener('click', () => {
    const data = collect();
    if (!data.to && !data.cc && !data.bcc) return toast(t('compose.need_rcpt'), 'err');
    openSchedulePicker({
      initialTs: scheduledAt,
      onPick: (ts) => doSend(ts),
    });
  });
  el.querySelector('#c-discard').addEventListener('click', async () => {
    if (draftId && !confirm(t('compose.discard_confirm'))) return;
    if (draftId) await API.del('/drafts/' + draftId).catch(() => {});
    document.dispatchEvent(new CustomEvent('mail:refresh'));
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
      scheduledAt: scheduledAt || null,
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
    const files = list.filter(a => !a.is_inline);
    attCount = files.length;
    const badge = el.querySelector('#c-att-badge');
    if (badge) {
      badge.hidden = attCount === 0;
      badge.textContent = String(attCount);
    }
    el.querySelector('#atch-list').innerHTML = files.map(a => `
      <div class="atch-item">${icon('file')}
        <div class="meta"><div class="n">${esc(a.filename)}</div><div class="s">${fmtBytes(a.size)}</div></div>
        <button type="button" class="btn btn-icon btn-ghost" data-delatt="${a.id}" title="${t('mail.delete')}">${icon('x')}</button>
      </div>`).join('');
    el.querySelectorAll('[data-delatt]').forEach(b => b.addEventListener('click', async () => {
      await API.del('/attachments/' + b.dataset.delatt);
      refreshAtts();
    }));
  }

  async function doSend(targetScheduledAt = null) {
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
        scheduledAt: targetScheduledAt || undefined,
      });
      clearInterval(saveTimer);
      close();
      if (r.scheduled) toast(t('compose.scheduled_ok', { time: fmtFull(parseInt(targetScheduledAt)) }), 'ok');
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

// ---------- 智能分层富文本工具栏（桌面完整显示；移动端零横向滑动 + Aa 格式面板） ----------
function buildToolbar(el, area) {
  const wrap = el.querySelector('#ed-toolbar-wrap');
  wrap.innerHTML = `
    <div class="editor-toolbar ed-primary" id="ed-toolbar">
      <button type="button" data-cmd="undo" title="${t('compose.toolbar_undo')}">↶</button>
      <button type="button" data-cmd="redo" title="${t('compose.toolbar_redo')}">↷</button>
      <span class="sep"></span>
      <button type="button" data-cmd="bold" data-state="bold" title="${t('compose.toolbar_bold')}"><b>B</b></button>
      <button type="button" data-cmd="italic" data-state="italic" title="${t('compose.toolbar_italic')}"><i>I</i></button>
      <button type="button" data-cmd="underline" data-state="underline" title="${t('compose.toolbar_underline')}"><u>U</u></button>
      <button type="button" data-cmd="insertUnorderedList" data-state="insertUnorderedList" title="${t('compose.toolbar_ul')}">${icon('listUl')}</button>
      <button type="button" data-inline-tool="link" title="${t('compose.toolbar_link')}">${icon('link')}</button>
      <button type="button" class="ed-more-toggle" id="ed-more-toggle" title="${t('compose.toolbar_more')}" aria-expanded="false">Aa</button>
      <span class="sep ed-desk-only"></span>
      <div class="ed-desk-inline">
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
          <option value="1">1</option><option value="2">2</option><option value="3">3</option>
          <option value="4">4</option><option value="5">5</option><option value="6">6</option><option value="7">7</option>
        </select>
        <button type="button" data-cmd="strikeThrough" data-state="strikeThrough" title="${t('compose.toolbar_strike')}"><s>S</s></button>
        <button type="button" data-cmd="insertOrderedList" data-state="insertOrderedList" title="${t('compose.toolbar_ol')}">${icon('listOl')}</button>
        <button type="button" data-cmd="formatBlock:h3" title="${t('compose.toolbar_h3')}">H</button>
        <button type="button" data-cmd="formatBlock:blockquote" title="${t('compose.toolbar_quote')}">❝</button>
        <button type="button" data-cmd="formatBlock:pre" title="${t('compose.toolbar_code')}">&lt;/&gt;</button>
        <span class="sep"></span>
        <button type="button" data-cmd="justifyLeft" title="${t('compose.align_left')}">⯇</button>
        <button type="button" data-cmd="justifyCenter" title="${t('compose.align_center')}">≡</button>
        <button type="button" data-cmd="justifyRight" title="${t('compose.align_right')}">⯈</button>
        <button type="button" data-cmd="justifyFull" title="${t('compose.align_justify')}">▤</button>
        <span class="sep"></span>
        <button type="button" data-inline-tool="color" title="${t('compose.toolbar_color')}">${icon('palette')}</button>
        <button type="button" data-inline-tool="image" title="${t('compose.toolbar_image')}">${icon('image')}</button>
        <button type="button" data-cmd="insertHorizontalRule" title="${t('compose.toolbar_hr')}">─</button>
        <button type="button" data-cmd="removeFormat" title="${t('compose.toolbar_clear')}">✕</button>
      </div>
    </div>

    <div class="ed-format-drawer" id="ed-format-drawer" hidden>
      <div class="edf-row">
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
          <option value="1">1</option><option value="2">2</option><option value="3">3</option>
          <option value="4">4</option><option value="5">5</option><option value="6">6</option><option value="7">7</option>
        </select>
        <button type="button" data-cmd="strikeThrough" data-state="strikeThrough" title="${t('compose.toolbar_strike')}"><s>S</s></button>
        <button type="button" data-cmd="formatBlock:h3" title="${t('compose.toolbar_h3')}">H</button>
        <button type="button" data-cmd="formatBlock:blockquote" title="${t('compose.toolbar_quote')}">❝</button>
        <button type="button" data-cmd="formatBlock:pre" title="${t('compose.toolbar_code')}">&lt;/&gt;</button>
      </div>
      <div class="edf-row">
        <button type="button" data-cmd="insertOrderedList" data-state="insertOrderedList" title="${t('compose.toolbar_ol')}">${icon('listOl')}</button>
        <button type="button" data-cmd="justifyLeft" title="${t('compose.align_left')}">⯇</button>
        <button type="button" data-cmd="justifyCenter" title="${t('compose.align_center')}">≡</button>
        <button type="button" data-cmd="justifyRight" title="${t('compose.align_right')}">⯈</button>
        <button type="button" data-cmd="justifyFull" title="${t('compose.align_justify')}">▤</button>
        <button type="button" data-cmd="insertHorizontalRule" title="${t('compose.toolbar_hr')}">─</button>
        <button type="button" data-inline-tool="image" title="${t('compose.toolbar_image')}">${icon('image')}</button>
        <button type="button" data-cmd="removeFormat" title="${t('compose.toolbar_clear')}">✕</button>
      </div>
      <div class="edf-colors">
        <div class="edf-color-group">
          <span>${t('compose.toolbar_text_color')}</span>
          ${TEXT_COLORS.map(c => `<button type="button" class="color-dot" data-fore="${c}" style="background:${c}" title="${c}"></button>`).join('')}
        </div>
        <div class="edf-color-group">
          <span>${t('compose.toolbar_bg_color')}</span>
          ${HILITE_COLORS.map(c => `<button type="button" class="color-dot ${c === 'transparent' ? 'dot-clear' : ''}" data-hilite="${c}" style="background:${c === 'transparent' ? '#fff' : c}" title="${c}"></button>`).join('')}
        </div>
      </div>
    </div>

    <div class="ed-inline-popover" id="ed-inline-popover" hidden></div>`;

  const drawer = wrap.querySelector('#ed-format-drawer');
  const moreToggle = wrap.querySelector('#ed-more-toggle');
  const popover = wrap.querySelector('#ed-inline-popover');
  let savedRange = null;

  const saveSelection = () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && area.contains(sel.anchorNode)) {
      savedRange = sel.getRangeAt(0).cloneRange();
    }
  };
  const restoreSelection = () => {
    area.focus();
    if (savedRange) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(savedRange);
    }
  };

  const syncActiveStates = () => {
    if (!wrap.isConnected) return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || !area.contains(sel.anchorNode)) return;
    wrap.querySelectorAll('[data-state]').forEach(btn => {
      try { btn.classList.toggle('is-active', document.queryCommandState(btn.dataset.state)); } catch {}
    });
  };

  moreToggle.addEventListener('mousedown', e => e.preventDefault());
  moreToggle.addEventListener('click', () => {
    const open = drawer.hidden;
    drawer.hidden = !open;
    popover.hidden = true;
    moreToggle.classList.toggle('is-active', open);
    moreToggle.setAttribute('aria-expanded', String(open));
  });

  const exec = (cmd, val = null) => {
    area.focus();
    if (cmd.startsWith('formatBlock:')) document.execCommand('formatBlock', false, cmd.split(':')[1]);
    else document.execCommand(cmd, false, val);
    area.dispatchEvent(new Event('input', { bubbles: true }));
    syncActiveStates();
  };

  wrap.querySelectorAll('[data-cmd]').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', () => exec(btn.dataset.cmd));
  });

  wrap.querySelectorAll('[data-fore]').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', () => exec('foreColor', btn.dataset.fore));
  });
  wrap.querySelectorAll('[data-hilite]').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', () => exec('hiliteColor', btn.dataset.hilite));
  });

  wrap.querySelectorAll('[data-font]').forEach(sel => {
    sel.addEventListener('change', (e) => {
      if (!e.target.value) return;
      exec('fontName', e.target.value);
      e.target.value = '';
    });
  });
  wrap.querySelectorAll('[data-size]').forEach(sel => {
    sel.addEventListener('change', (e) => {
      if (!e.target.value) return;
      exec('fontSize', e.target.value);
      e.target.value = '';
    });
  });

  // 轻量内联弹条（链接 / 图片 / 桌面调色板），告别原生态 prompt()
  const openInlinePopover = (kind) => {
    if (!popover.hidden && popover.dataset.kind === kind) {
      popover.hidden = true;
      return;
    }
    saveSelection();
    popover.dataset.kind = kind;
    popover.hidden = false;
    if (kind === 'color') {
      popover.innerHTML = `
        <div class="edf-colors">
          <div class="edf-color-group">
            <span>${t('compose.toolbar_text_color')}</span>
            ${TEXT_COLORS.map(c => `<button type="button" class="color-dot" data-pop-fore="${c}" style="background:${c}"></button>`).join('')}
          </div>
          <div class="edf-color-group">
            <span>${t('compose.toolbar_bg_color')}</span>
            ${HILITE_COLORS.map(c => `<button type="button" class="color-dot ${c === 'transparent' ? 'dot-clear' : ''}" data-pop-hilite="${c}" style="background:${c === 'transparent' ? '#fff' : c}"></button>`).join('')}
          </div>
        </div>`;
      popover.querySelectorAll('[data-pop-fore]').forEach(b => {
        b.addEventListener('mousedown', e => e.preventDefault());
        b.addEventListener('click', () => { restoreSelection(); exec('foreColor', b.dataset.popFore); popover.hidden = true; });
      });
      popover.querySelectorAll('[data-pop-hilite]').forEach(b => {
        b.addEventListener('mousedown', e => e.preventDefault());
        b.addEventListener('click', () => { restoreSelection(); exec('hiliteColor', b.dataset.popHilite); popover.hidden = true; });
      });
    } else {
      const isImg = kind === 'image';
      popover.innerHTML = `
        <div class="ed-url-bar">
          <input class="input" id="ed-url-in" type="url" placeholder="${esc(isImg ? t('compose.img_url') : t('compose.link_prompt'))}" value="https://">
          <button type="button" class="btn btn-sm btn-primary" id="ed-url-ok">${t('contacts.save')}</button>
          <button type="button" class="btn btn-sm btn-ghost" id="ed-url-cancel">${icon('x')}</button>
        </div>`;
      const uIn = popover.querySelector('#ed-url-in');
      uIn.focus();
      uIn.select();
      const applyUrl = () => {
        const val = uIn.value.trim();
        popover.hidden = true;
        if (!val || val === 'https://') return;
        restoreSelection();
        exec(isImg ? 'insertImage' : 'createLink', val);
      };
      popover.querySelector('#ed-url-ok').addEventListener('click', applyUrl);
      popover.querySelector('#ed-url-cancel').addEventListener('click', () => { popover.hidden = true; });
      uIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); applyUrl(); } else if (e.key === 'Escape') popover.hidden = true; });
    }
  };

  wrap.querySelectorAll('[data-inline-tool]').forEach(btn => {
    btn.addEventListener('mousedown', e => e.preventDefault());
    btn.addEventListener('click', () => openInlinePopover(btn.dataset.inlineTool));
  });

  return syncActiveStates;
}
