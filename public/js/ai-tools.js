import { API, esc, icon } from './api.js';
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

export function aiBar(compose = false) {
  return `<div class="ai-tools">
    <div class="ai-actions">
      ${compose ? `<input class="input ai-instruction" placeholder="${esc(t('ai.inline_ph'))}" aria-label="${t('ai.write')}" maxlength="2000">
        ${picker('tone', 'ai.tone', Object.fromEntries(tones.map(k => [k, t('ai.tone_' + k)])), 'professional')}
        <button class="btn btn-sm ai-action" data-ai="write">${t('ai.draft')}</button>` : ''}
      <div class="ai-translate">
        <button class="btn btn-sm ai-action" data-ai="translate">${icon('globe')} ${t('ai.translate')}</button>
        ${picker(compose ? 'composeLang' : 'readLang', 'ai.translate_to', languages, getLocale())}
      </div>
      ${compose ? `<button class="btn btn-ghost btn-sm" data-undo hidden>↶ ${t('compose.toolbar_undo')}</button>` :
        `<button class="btn btn-sm ai-action" data-ai="analyze">${t('ai.analyze')}</button>
         <button class="btn btn-sm ai-action" data-ai="reply">${icon('reply')} ${t('ai.reply')}</button>`}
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
    output.textContent = btn.dataset.ai === 'analyze' ? t('ai.analyzing') : t('ai.generating');
    try {
      const lang = tools.querySelector('.ai-translate select').value;
      await run(btn.dataset.ai, lang, output);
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

export function bindReadAI(root, msg, editReply) {
  bindActions(root, async (action, lang, output) => {
    const text = messageText(msg);
    let html;
    let generated;
    if (action === 'translate') {
      const translated = await translate([msg.subject, text].filter(Boolean).join('\n\n'), lang, output);
      html = `<div class="ai-text" dir="auto">${esc(translated)}</div>`;
    } else if (action === 'analyze') {
      html = analysisHtml(await API.post('/ai/analyze', { subject: msg.subject, text: text.slice(0, 12000), lang: getLocale() }));
    } else {
      generated = await write(t('ai.reply_prompt'), 'professional', msg.subject + '\n' + text);
      html = generated.html + `<button class="btn btn-sm btn-primary" data-edit-reply>${t('ai.edit_reply')}</button>`;
    }
    if (!output.isConnected) return;
    output.innerHTML = `<button class="btn btn-sm btn-icon btn-ghost ai-close" aria-label="${t('contacts.cancel')}">${icon('x')}</button>${html}`;
    output.querySelector('.ai-close').onclick = () => { output.hidden = true; };
    if (generated) output.querySelector('[data-edit-reply]').onclick = () => editReply(generated.html);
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
  bindActions(el, async (action, lang, output) => {
    const before = snapshot();
    const copy = area.cloneNode(true);
    const tail = [...copy.querySelectorAll(':scope > [data-mail-tail]')];
    tail.forEach(n => n.remove());
    const text = htmlText(copy.innerHTML);
    const images = [...copy.querySelectorAll('img')].map(img => img.outerHTML).join('');
    let html, title = subject.value;
    if (action === 'write') {
      const instruction = [prompt.value.trim(), title.trim(), text].filter(Boolean).join('\n\n');
      if (!instruction && !isReply) { throw new Error(t('ai.inline_ph')); }
      const generated = await write(instruction || t('ai.reply_prompt'), el.querySelector('[data-pref="tone"]').value,
        isReply ? messageText(msg) : '');
      html = generated.html;
      if (!title.trim()) title = generated.subject || '';
    } else {
      const translated = await translate(text, lang, output);
      html = '<p>' + esc(translated).replace(/\n/g, '<br>') + '</p>';
    }
    if (!area.isConnected) return;
    if (area.innerHTML !== before.html || subject.value !== before.subject) throw new Error(t('ai.edited'));
    apply({ html: html + images + tail.map(n => n.outerHTML).join(''), subject: title });
    previous = before;
    undo.hidden = false;
    output.hidden = true;
  });
}
