import { API, esc, icon, modal, toast } from './api.js';
import { t, getLocale } from './i18n.js';
import { sanitizeHtml, htmlText, messageText } from './mail-content.js';

const languages = { zh: '简体中文', en: 'English', fr: 'Français', es: 'Español', pt: 'Português', ru: 'Русский', ar: 'العربية', hi: 'हिन्दी', bn: 'বাংলা', ur: 'اردو', ja: '日本語', de: 'Deutsch', ko: '한국어' };
const tones = ['professional', 'friendly', 'formal', 'concise'];
const prefKey = key => `om_ai_${API.user?.id}_${key}`;

function picker(key, label, options, fallback) {
  const saved = localStorage.getItem(prefKey(key)) || fallback;
  return `<select class="ai-picker" data-pref="${key}" aria-label="${t(label)}" title="${t(label)}">
    ${Object.entries(options).map(([code, name]) => `<option value="${code}" ${code === saved ? 'selected' : ''}>${name}</option>`).join('')}
  </select>`;
}

const COMPOSE_SCENARIOS = ['followup', 'meeting', 'apology', 'thanks', 'leave', 'coop'];

export function aiBar(compose = false) {
  if (compose) {
    return `<div class="ai-tools compose-ai-panel">
      <div class="ai-actions ai-compose-top">
        <input class="input ai-instruction" placeholder="${esc(t('ai.inline_ph'))}" aria-label="${t('ai.write')}" maxlength="2000">
        ${picker('tone', 'ai.tone', Object.fromEntries(tones.map(k => [k, t('ai.tone_' + k)])), 'professional')}
        <button type="button" class="btn btn-sm btn-primary ai-action-primary" data-ai="write">${icon('sparkles')} ${t('ai.draft')}</button>
      </div>
      <div class="ai-quick-row">
        <button type="button" class="btn btn-sm ai-chip" data-ai="polish">${icon('wand')} ${t('ai.polish')}</button>
        <button type="button" class="btn btn-sm ai-chip" data-ai="expand">${t('ai.expand')}</button>
        <button type="button" class="btn btn-sm ai-chip" data-ai="shorten">${t('ai.shorten')}</button>
        <button type="button" class="btn btn-sm ai-chip" data-ai="fix_grammar">${icon('check')} ${t('ai.fix_grammar')}</button>
        <button type="button" class="btn btn-sm ai-chip" data-ai="subjects">${t('ai.suggest_subjects')}</button>
        <div class="ai-translate">
          <button type="button" class="btn btn-sm ai-action" data-ai="translate">${icon('globe')} ${t('ai.translate')}</button>
          ${picker('composeLang', 'ai.translate_to', languages, getLocale())}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-undo hidden>↶ ${t('compose.toolbar_undo')}</button>
      </div>
      <div class="ai-scenario-chips">
        <span class="ai-sc-label">${t('ai.scenarios_label')}</span>
        ${COMPOSE_SCENARIOS.map(k => `<button type="button" class="ai-sc-chip" data-scenario="${k}">${esc(t('ai.sc_' + k))}</button>`).join('')}
      </div>
      <div class="ai-output" role="status" aria-live="polite" hidden></div>
    </div>`;
  }

  return `<div class="ai-tools read-ai-tools">
    <div class="ai-actions">
      <button type="button" class="btn btn-sm ai-action" data-ai="analyze">${icon('sparkles')} ${t('ai.analyze')}</button>
      <button type="button" class="btn btn-sm ai-action" data-ai="smart_replies">${icon('reply')} ${t('ai.smart_replies')}</button>
      <button type="button" class="btn btn-sm ai-action" data-ai="extract_event">${icon('calendar')} ${t('ai.extract_event')}</button>
      <button type="button" class="btn btn-sm ai-action" data-ai="security">${icon('shield')} ${t('ai.security_check')}</button>
      <button type="button" class="btn btn-sm ai-action" data-ai-ask-toggle>${icon('chat')} ${t('ai.ask_btn')}</button>
      <div class="ai-translate">
        <button type="button" class="btn btn-sm ai-action" data-ai="translate">${icon('globe')} ${t('ai.translate')}</button>
        ${picker('readLang', 'ai.translate_to', languages, getLocale())}
      </div>
    </div>
    <div class="ai-ask-box" hidden>
      <input class="input ai-ask-input" placeholder="${esc(t('ai.ask_ph'))}" maxlength="1500">
      <button type="button" class="btn btn-sm btn-primary ai-ask-send">${icon('send')} ${t('ai.ask_send')}</button>
    </div>
    <div class="ai-output" role="status" aria-live="polite" hidden></div>
  </div>`;
}

function bindActions(root, run) {
  const tools = root.querySelector('.ai-tools');
  const output = tools.querySelector('.ai-output');
  tools.querySelectorAll('[data-pref]').forEach(el => el.onchange = () => localStorage.setItem(prefKey(el.dataset.pref), el.value));
  tools.querySelectorAll('[data-ai]').forEach(btn => btn.onclick = async () => {
    const controls = tools.querySelectorAll('button, select, input');
    controls.forEach(b => b.disabled = true);
    output.hidden = false;
    output.classList.remove('ai-error');
    const act = btn.dataset.ai;
    output.textContent = (act === 'analyze' || act === 'security' || act === 'extract_event') ? t('ai.analyzing') : t('ai.generating');
    try {
      const lang = tools.querySelector('.ai-translate select').value;
      await run(act, lang, output);
    } catch (err) {
      output.textContent = err.message;
      output.classList.add('ai-error');
    } finally {
      controls.forEach(b => b.disabled = false);
    }
  });
}

async function translate(text, targetLang, output) {
  if (!text) throw new Error(t('mail.empty_mail'));
  if (text.length > 48000) throw new Error(t('ai.too_long'));
  const parts = [];
  while (text && output.isConnected) {
    let end = Math.min(text.length, 3000);
    if (text.length > end) {
      const line = text.lastIndexOf('\n', end);
      if (line > 1500) end = line;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    const part = text.slice(0, end);
    text = text.slice(end).trimStart();
    const r = await API.post('/ai/translate', { text: part, targetLang });
    if (!r.translated?.trim()) throw new Error(t('ai.empty_result'));
    parts.push(r.translated);
  }
  return parts.join('\n');
}

async function write(instruction, tone, original = '') {
  if (instruction.length > 12000) throw new Error(t('ai.too_long'));
  const r = await API.post('/ai/write', { instruction, tone, lang: getLocale(), original: original.slice(0, 12000) });
  const html = sanitizeHtml(r.body_html, { ai: true });
  if (!htmlText(html)) throw new Error(t('ai.empty_result'));
  return { html, subject: r.subject };
}

function analysisHtml(r) {
  const section = (title, items) => Array.isArray(items) && items.length ?
    `<b>${t(title)}</b><ul>${items.map(v => `<li>${esc(v)}</li>`).join('')}</ul>` : '';
  return `<b>${t('ai.summary')}</b> ${r.sentiment ? `<span class="badge">${esc(r.sentiment)}</span>` : ''}
    <p>${esc(r.summary)}</p>${section('ai.key_points', r.key_points)}${section('ai.action_items', r.action_items)}
    ${r.suggested_reply_hint ? `<b>${t('ai.reply_hint')}</b> ${esc(r.suggested_reply_hint)}` : ''}`;
}

function securityHtml(r) {
  const riskClass = r.risk === 'high' ? 'badge-red' : r.risk === 'medium' ? 'badge-amber' : 'badge-green';
  const riskLabel = t('ai.risk_' + (r.risk || 'medium'));
  return `<div class="ai-sec-head"><b>${t('ai.security_check')}</b> <span class="badge ${riskClass}">${esc(riskLabel)}</span></div>
    <p>${esc(r.summary)}</p>
    ${Array.isArray(r.flags) && r.flags.length ? `<ul>${r.flags.map(f => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    ${r.advice ? `<p><b>${t('ai.security_advice')}:</b> ${esc(r.advice)}</p>` : ''}`;
}

export function bindReadAI(root, msg, callbacks) {
  const editReply = typeof callbacks === 'function' ? callbacks : callbacks?.onReply;
  const openCalendar = typeof callbacks === 'object' ? callbacks?.onCalendar : null;
  const tools = root.querySelector('.ai-tools');
  const output = tools.querySelector('.ai-output');
  const askBox = tools.querySelector('.ai-ask-box');
  const askInput = tools.querySelector('.ai-ask-input');
  const askSend = tools.querySelector('.ai-ask-send');
  const qaHistory = [];

  const setOutput = (innerHtml) => {
    if (!output.isConnected) return;
    output.hidden = false;
    output.classList.remove('ai-error');
    output.innerHTML = `<button type="button" class="btn btn-sm btn-icon btn-ghost ai-close" aria-label="${t('contacts.cancel')}">${icon('x')}</button>${innerHtml}`;
    output.querySelector('.ai-close').onclick = () => { output.hidden = true; };
  };

  tools.querySelector('[data-ai-ask-toggle]')?.addEventListener('click', () => {
    askBox.hidden = !askBox.hidden;
    if (!askBox.hidden) askInput.focus();
  });

  const runAsk = async () => {
    const question = askInput.value.trim();
    if (!question) return askInput.focus();
    const controls = tools.querySelectorAll('button, select, input');
    controls.forEach(b => b.disabled = true);
    output.hidden = false;
    output.classList.remove('ai-error');
    output.textContent = t('ai.analyzing');
    try {
      const r = await API.post('/ai/ask', {
        subject: msg.subject,
        from: msg.from_addr,
        text: messageText(msg).slice(0, 12000),
        question,
        history: qaHistory,
        lang: getLocale(),
      });
      qaHistory.push({ role: 'user', content: question }, { role: 'assistant', content: r.answer });
      askInput.value = '';
      const threadHtml = qaHistory.map(h =>
        `<div class="ai-qa-item ${h.role}"><b>${h.role === 'user' ? t('ai.qa_you') : 'AI'}:</b> <span class="ai-text">${esc(h.content)}</span></div>`
      ).join('');
      setOutput(`<div class="ai-qa-list">${threadHtml}</div>`);
    } catch (err) {
      output.textContent = err.message;
      output.classList.add('ai-error');
    } finally {
      controls.forEach(b => b.disabled = false);
      askInput.focus();
    }
  };
  askSend?.addEventListener('click', runAsk);
  askInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); runAsk(); }
  });

  bindActions(root, async (action, lang, outEl) => {
    const text = messageText(msg);
    if (action === 'translate') {
      const translated = await translate([msg.subject, text].filter(Boolean).join('\n\n'), lang, outEl);
      setOutput(`<div class="ai-text" dir="auto">${esc(translated)}</div>`);
      return;
    }
    if (action === 'analyze') {
      const r = await API.post('/ai/analyze', { subject: msg.subject, text: text.slice(0, 12000), lang: getLocale() });
      setOutput(analysisHtml(r));
      return;
    }
    if (action === 'security') {
      const r = await API.post('/ai/security-check', {
        subject: msg.subject,
        from: msg.from_addr,
        authResults: msg.auth_results || '',
        spamScore: msg.spam_score || 0,
        text: text.slice(0, 10000),
        lang: getLocale(),
      });
      setOutput(securityHtml(r));
      return;
    }
    if (action === 'extract_event') {
      const ev = await API.post('/ai/extract-event', {
        subject: msg.subject,
        text: text.slice(0, 10000),
        date: msg.delivered_at,
        lang: getLocale(),
      });
      if (!ev.found) {
        setOutput(`<b>${t('ai.extract_event')}</b><p>${esc(ev.reason || t('ai.event_none'))}</p>`);
        return;
      }
      setOutput(`
        <b>${icon('calendar')} ${esc(ev.title)}</b>
        <div class="ai-event-meta">
          ${ev.start ? `<div><b>${t('mail.cal_start')}:</b> ${esc(ev.start.replace('T', ' '))}</div>` : ''}
          ${ev.end ? `<div><b>${t('mail.cal_end')}:</b> ${esc(ev.end.replace('T', ' '))}</div>` : ''}
          ${ev.location ? `<div><b>${t('mail.cal_location')}:</b> ${esc(ev.location)}</div>` : ''}
          ${ev.note ? `<div><b>${t('mail.cal_note')}:</b> ${esc(ev.note)}</div>` : ''}
        </div>
        ${openCalendar ? `<button type="button" class="btn btn-sm btn-primary" data-add-cal style="margin-top:8px">${icon('calendar')} ${t('mail.add_calendar')}</button>` : ''}
      `);
      outEl.querySelector('[data-add-cal]')?.addEventListener('click', () => openCalendar(ev));
      return;
    }
    if (action === 'smart_replies') {
      const r = await API.post('/ai/smart-replies', {
        subject: msg.subject,
        from: msg.from_addr,
        text: text.slice(0, 10000),
        lang: getLocale(),
      });
      const replies = (r.replies || []).map(item => ({
        ...item,
        safeHtml: sanitizeHtml(item.body_html, { ai: true }),
      }));
      setOutput(`
        <b>${t('ai.smart_replies')}</b>
        <div class="ai-replies-grid">
          ${replies.map((rep, idx) => `
            <div class="ai-reply-card">
              <div class="ai-reply-head">
                <span class="badge badge-blue">${esc(rep.label)}</span>
                <button type="button" class="btn btn-sm btn-primary" data-pick-reply="${idx}">${t('ai.edit_reply')}</button>
              </div>
              <div class="ai-reply-preview">${rep.safeHtml}</div>
            </div>`).join('')}
        </div>
      `);
      outEl.querySelectorAll('[data-pick-reply]').forEach(btn => {
        btn.addEventListener('click', () => {
          const picked = replies[Number(btn.dataset.pickReply)];
          if (picked && editReply) editReply(picked.safeHtml);
        });
      });
      return;
    }
    // Fallback generic reply
    const generated = await write(t('ai.reply_prompt'), 'professional', msg.subject + '\n' + text);
    setOutput(generated.html + `<button type="button" class="btn btn-sm btn-primary" data-edit-reply>${t('ai.edit_reply')}</button>`);
    outEl.querySelector('[data-edit-reply]')?.addEventListener('click', () => editReply && editReply(generated.html));
  });
}

export function bindComposeAI(el, { mode, msg }) {
  const area = el.querySelector('#ed-area');
  const subject = el.querySelector('[data-subject]');
  const prompt = el.querySelector('.ai-instruction');
  const undo = el.querySelector('[data-undo]');
  const isReply = ['reply', 'replyall'].includes(mode);
  let previous;
  const snapshot = () => ({ html: area.innerHTML, subject: subject.value });
  const apply = data => {
    area.innerHTML = data.html;
    subject.value = data.subject;
    area.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const reset = () => { previous = null; undo.hidden = true; };
  area.addEventListener('input', reset);
  subject.addEventListener('input', reset);
  undo.onclick = () => { if (previous) apply(previous); };
  prompt.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      el.querySelector('[data-ai="write"]').click();
    }
  };

  // 快捷写作场景芯片
  el.querySelectorAll('[data-scenario]').forEach(btn => {
    btn.addEventListener('click', () => {
      prompt.value = t('ai.sc_' + btn.dataset.scenario + '_prompt');
      prompt.focus();
      prompt.setSelectionRange(prompt.value.length, prompt.value.length);
    });
  });

  bindActions(el, async (action, lang, output) => {
    const before = snapshot();
    const copy = area.cloneNode(true);
    const tail = [...copy.querySelectorAll(':scope > [data-mail-tail]')];
    tail.forEach(n => n.remove());
    const text = htmlText(copy.innerHTML);
    const images = [...copy.querySelectorAll('img')].map(img => img.outerHTML).join('');
    const tone = el.querySelector('[data-pref="tone"]').value;

    if (action === 'subjects') {
      const sourceText = text || prompt.value.trim();
      if (!sourceText) throw new Error(t('ai.need_body_first'));
      const r = await API.post('/ai/subjects', { text: sourceText, currentSubject: subject.value, lang: getLocale() });
      if (!output.isConnected) return;
      output.hidden = false;
      output.innerHTML = `
        <button type="button" class="btn btn-sm btn-icon btn-ghost ai-close" aria-label="${t('contacts.cancel')}">${icon('x')}</button>
        <b>${t('ai.suggest_subjects')}</b>
        <div class="ai-subject-list">
          ${r.subjects.map(s => `<button type="button" class="ai-subject-opt" data-sub-pick="${esc(s)}">${esc(s)}</button>`).join('')}
        </div>`;
      output.querySelector('.ai-close').onclick = () => { output.hidden = true; };
      output.querySelectorAll('[data-sub-pick]').forEach(b => b.addEventListener('click', () => {
        subject.value = b.dataset.subPick;
        subject.dispatchEvent(new Event('input', { bubbles: true }));
        output.hidden = true;
        toast(t('ai.subject_applied'), 'ok');
      }));
      return;
    }

    let html, title = subject.value, notes = [];
    if (action === 'write') {
      const instruction = [prompt.value.trim(), title.trim(), text].filter(Boolean).join('\n\n');
      if (!instruction && !isReply) { throw new Error(t('ai.inline_ph')); }
      const generated = await write(instruction || t('ai.reply_prompt'), tone, isReply ? messageText(msg) : '');
      html = generated.html;
      if (!title.trim()) title = generated.subject || '';
    } else if (['polish', 'expand', 'shorten', 'fix_grammar'].includes(action)) {
      if (!text) throw new Error(t('ai.need_body_first'));
      const r = await API.post('/ai/rewrite', { text, action, tone, lang: getLocale() });
      html = sanitizeHtml(r.body_html, { ai: true });
      if (!htmlText(html)) throw new Error(t('ai.empty_result'));
      notes = r.notes || [];
    } else {
      const translated = await translate(text, lang, output);
      html = '<p>' + esc(translated).replace(/\n/g, '<br>') + '</p>';
    }

    if (!area.isConnected) return;
    if (area.innerHTML !== before.html || subject.value !== before.subject) throw new Error(t('ai.edited'));
    apply({ html: html + images + tail.map(n => n.outerHTML).join(''), subject: title });
    previous = before;
    undo.hidden = false;
    if (notes.length) {
      output.hidden = false;
      output.innerHTML = `<button type="button" class="btn btn-sm btn-icon btn-ghost ai-close" aria-label="${t('contacts.cancel')}">${icon('x')}</button>
        <b>${t('ai.rewrite_notes')}</b><ul>${notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>`;
      output.querySelector('.ai-close').onclick = () => { output.hidden = true; };
    } else {
      output.hidden = true;
    }
  });
}

// ---------- 收件箱 / 批量邮件 AI 简报弹窗 ----------
export function openInboxDigestModal({ folderId, selectedIds = [], onOpenMessage }) {
  const m = modal({
    title: selectedIds.length ? t('ai.digest_selected_title', { n: selectedIds.length }) : t('ai.digest_title'),
    wide: true,
    body: `<div id="digest-box"><div class="spinner"></div><p style="text-align:center;color:var(--text-3);font-size:13px">${t('ai.analyzing')}</p></div>`,
    footer: `<button class="btn" id="digest-retry" style="display:none">${icon('refresh')} ${t('admin.refresh')}</button><button class="btn btn-primary" data-close>${t('dom.close')}</button>`,
  });
  const box = m.el.querySelector('#digest-box');
  const retry = m.el.querySelector('#digest-retry');

  async function load() {
    retry.style.display = 'none';
    box.innerHTML = `<div class="spinner"></div><p style="text-align:center;color:var(--text-3);font-size:13px">${t('ai.analyzing')}</p>`;
    try {
      const r = await API.post('/ai/digest', {
        folderId: selectedIds.length ? undefined : folderId,
        messageIds: selectedIds.length ? selectedIds : undefined,
        lang: getLocale(),
      });
      if (!box.isConnected) return;
      retry.style.display = '';
      box.innerHTML = `
        <div class="digest-section">
          <div class="digest-head"><span class="badge badge-blue">${t('ai.digest_count', { n: r.count })}</span></div>
          <p class="digest-overview">${esc(r.overview)}</p>
        </div>
        ${r.urgent?.length ? `
          <div class="digest-section">
            <h4>${icon('alert')} ${t('ai.digest_urgent')}</h4>
            <div class="digest-urgent-list">
              ${r.urgent.map(u => `
                <button type="button" class="digest-urgent-item" data-jump-msg="${u.id}">
                  <div class="du-top"><b>${esc(u.subject || t('mail.no_subject'))}</b><span>${esc(u.from || '')}</span></div>
                  <div class="du-reason">${esc(u.reason || '')}</div>
                </button>`).join('')}
            </div>
          </div>` : ''}
        ${r.action_items?.length ? `
          <div class="digest-section">
            <h4>${icon('check')} ${t('ai.action_items')}</h4>
            <ul class="digest-list">${r.action_items.map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          </div>` : ''}
        ${r.notifications?.length ? `
          <div class="digest-section">
            <h4>${icon('subscriptions')} ${t('ai.digest_notices')}</h4>
            <ul class="digest-list">${r.notifications.map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          </div>` : ''}
        ${r.suggestion ? `<div class="digest-tip"><b>${t('ai.digest_tip')}:</b> ${esc(r.suggestion)}</div>` : ''}`;
      box.querySelectorAll('[data-jump-msg]').forEach(btn => btn.addEventListener('click', () => {
        const id = Number(btn.dataset.jumpMsg);
        m.close();
        if (onOpenMessage) onOpenMessage(id);
      }));
    } catch (e) {
      if (!box.isConnected) return;
      retry.style.display = '';
      box.innerHTML = `<div class="empty-state">${icon('alert')}<div style="color:var(--danger)">${esc(e.message)}</div></div>`;
    }
  }
  retry.addEventListener('click', load);
  load();
}
