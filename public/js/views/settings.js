// 设置：个人资料 / 安全 / 客户端与服务 / 过滤规则 / 黑名单 / 语言 / AI 助手 / 邮件模板（i18n 已接入）
import { API, icon, toast, esc, modal, fmtFull, fmtBytes, copyText, toggleTheme, CREDIT_HTML } from '../api.js';
import { t, getLocale, setLocale, installedLocales } from '../i18n.js';

let section = 'profile';

export async function render(main) {
  section = 'profile';
  main.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h2>${t('settings.title')}</h2><div class="sub">${t('settings.sub')}</div></div>
        <div class="mobile-only-actions">
          <button class="btn btn-sm" id="s-m-theme" type="button">${icon('sun')} ${t('nav.theme')}</button>
          <button class="btn btn-sm btn-danger" id="s-m-logout" type="button">${icon('logout')} ${t('nav.logout')}</button>
        </div>
      </div>
      <div class="settings-grid">
        <div class="settings-nav">
          <button data-s="profile" class="active">${t('settings.profile')}</button>
          <button data-s="security">${t('settings.security')}</button>
          <button data-s="services">${t('settings.services')}</button>
          <button data-s="ai">${t('ai.title')}</button>
          <button data-s="templates">${t('tpl.title')}</button>
          <button data-s="filters">${t('settings.filters')}</button>
          <button data-s="blacklist">${t('spam.title')}</button>
          <button data-s="language">${t('settings.language')}</button>
        </div>
        <div id="s-body" style="flex:1;min-width:0"></div>
      </div>
      <div class="mobile-credit">${CREDIT_HTML}</div>
    </div>`;
  main.querySelectorAll('[data-s]').forEach(b => b.addEventListener('click', () => {
    section = b.dataset.s;
    main.querySelectorAll('[data-s]').forEach(x => x.classList.toggle('active', x.dataset.s === section));
    renderSection();
  }));
  main.querySelector('#s-m-theme')?.addEventListener('click', toggleTheme);
  main.querySelector('#s-m-logout')?.addEventListener('click', () => {
    API.logout();
    toast(t('nav.logout'), 'ok');
    location.hash = '#/login';
  });
  renderSection();
}

async function renderSection() {
  const el = document.getElementById('s-body');
  const views = {
    profile: profileView, security: securityView, services: servicesView, ai: aiView, templates: templatesView,
    filters: filtersView, blacklist: blacklistView, language: languageView,
  };
  el.innerHTML = '<div class="spinner"></div>';
  await views[section](el);
}

// ---------- AI 助手 ----------
// 常见 OpenAI 兼容服务预设：选择后自动填入接口地址与模型（API Key 不动，custom 可自由填写）
const AI_PRESETS = [
  { id: 'custom', baseUrl: '', model: '' },
  { id: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  { id: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { id: 'glm', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  { id: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' },
];
function detectAiPreset(baseUrl) {
  const u = String(baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
  if (!u) return 'custom';
  const hit = AI_PRESETS.find(p => p.id !== 'custom' && u === p.baseUrl.replace(/\/+$/, '').toLowerCase());
  return hit ? hit.id : 'custom';
}

async function aiView(el) {
  const r = await API.get('/ai/config');
  const c = r.config || {};
  const g = c.global || {};
  let selectedMode = c.mode === 'custom' ? 'custom' : 'global';
  const firstCustom = !c.baseUrl && !c.model && !c.hasKey;
  const preset = detectAiPreset(c.baseUrl);
  const isAdmin = API.user?.role === 'admin';

  const statusBadge = c.effectiveReady
    ? `<span class="badge badge-green">${c.effectiveSource === 'global' ? t('ai.status_using_global') : t('ai.status_using_custom')}</span>`
    : selectedMode === 'global'
      ? (g.configured ? `<span class="badge badge-amber">${t('ai.global_paused')}</span>` : `<span class="badge">${t('ai.global_unconfigured')}</span>`)
      : (c.hasKey ? `<span class="badge badge-amber">${t('ai.status_configured_disabled')}</span>` : `<span class="badge">${t('ai.status_not_configured')}</span>`);

  const globalStatusHtml = g.enabled
    ? `<span class="ai-dot ok"></span> ${esc(t('ai.global_ready_model', { model: g.model }))}`
    : g.configured
      ? `<span class="ai-dot warn"></span> ${esc(t('ai.global_paused'))}`
      : `<span class="ai-dot"></span> ${esc(t('ai.global_unconfigured'))}`;

  const customStatusHtml = c.hasKey && c.enabled
    ? `<span class="ai-dot ok"></span> ${esc(t('ai.custom_ready_model', { model: c.model || '-' }))}`
    : c.hasKey
      ? `<span class="ai-dot warn"></span> ${esc(t('ai.status_configured_disabled'))}`
      : `<span class="ai-dot"></span> ${esc(t('ai.custom_not_set'))}`;

  el.innerHTML = `
    <div class="card">
      <div class="card-head"><h3>${icon('sparkles')} ${t('ai.title')}</h3>${statusBadge}</div>
      <div class="card-body">
        <p style="font-size:12.5px;color:var(--text-2);margin-bottom:14px">${t('ai.sub')}</p>

        <div class="ai-mode-grid" role="radiogroup" aria-label="${esc(t('ai.source_title'))}">
          <button type="button" class="ai-mode-card ${selectedMode === 'global' ? 'active' : ''}" data-ai-mode="global" aria-pressed="${selectedMode === 'global'}">
            <div class="amc-top">
              <span class="amc-title">${icon('shield')} ${t('ai.mode_global')}</span>
              <span class="badge badge-blue">${t('ai.recommended')}</span>
            </div>
            <div class="amc-desc">${t('ai.mode_global_d')}</div>
            <div class="amc-status">${globalStatusHtml}</div>
          </button>
          <button type="button" class="ai-mode-card ${selectedMode === 'custom' ? 'active' : ''}" data-ai-mode="custom" aria-pressed="${selectedMode === 'custom'}">
            <div class="amc-top">
              <span class="amc-title">${icon('key')} ${t('ai.mode_custom')}</span>
              ${c.mode === 'custom' ? `<span class="badge badge-green">${t('ai.in_use')}</span>` : ''}
            </div>
            <div class="amc-desc">${t('ai.mode_custom_d')}</div>
            <div class="amc-status">${customStatusHtml}</div>
          </button>
        </div>

        <div id="ai-global-panel" style="display:${selectedMode === 'global' ? 'block' : 'none'};margin-top:16px">
          <div class="ai-global-box">
            <div class="agb-info">
              <div style="font-weight:600;margin-bottom:4px">${t('ai.global_panel_title')}</div>
              <div style="font-size:12.5px;color:var(--text-2);line-height:1.6">
                ${g.enabled
                  ? esc(t('ai.global_panel_ready', { model: g.model }))
                  : esc(t('ai.global_panel_empty'))}
                ${g.antispamEnabled ? `<div style="margin-top:6px"><span class="badge badge-green">${t('ai.global_antispam_active')}</span></div>` : ''}
              </div>
            </div>
            <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap;align-items:center">
              <button class="btn btn-primary" id="ai-save-global" type="button">${t('ai.use_global_btn')}</button>
              ${g.enabled ? `<button class="btn" id="ai-test-global" type="button">${t('ai.test')}</button>` : ''}
              ${isAdmin ? `<button class="btn btn-ghost" id="ai-goto-admin" type="button">${icon('sliders')} ${t('ai.goto_admin')}</button>` : ''}
              <span id="ai-global-out" style="font-size:12.5px;color:var(--text-3);word-break:break-all"></span>
            </div>
          </div>
        </div>

        <div id="ai-custom-panel" style="display:${selectedMode === 'custom' ? 'block' : 'none'};margin-top:16px">
          <div class="field"><label>${t('ai.provider')}</label>
            <select class="input" id="ai-provider">${AI_PRESETS.map(p => `<option value="${p.id}" ${preset === p.id ? 'selected' : ''}>${t('ai.preset_' + p.id)}</option>`).join('')}</select>
          </div>
          <div class="field"><label>${t('ai.baseUrl')}</label>
            <input class="input" id="ai-url" placeholder="${t('ai.baseUrlPh')}" value="${esc(c.baseUrl || '')}">
            <div class="field-hint">${t('ai.baseUrlHint')}</div>
          </div>
          <div class="form-row">
            <div class="field"><label>${t('ai.model')}</label>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <input class="input" id="ai-model" list="ai-models" placeholder="${t('ai.modelPh')}" value="${esc(c.model || '')}" style="flex:1;min-width:160px">
                <button class="btn btn-sm" id="ai-models-btn" type="button" title="${t('ai.models_fetch')}">${icon('refresh')} ${t('ai.models_fetch')}</button>
              </div>
              <datalist id="ai-models"></datalist>
              <div id="ai-models-out" class="field-hint" style="word-break:break-all"></div>
            </div>
            <div class="field"><label>${t('ai.apiKey')}${c.hasKey ? `（${esc(c.apiKeyMasked)}）` : ''}</label>
              <input class="input" id="ai-key" type="password" placeholder="${c.hasKey ? t('ai.apiKeyKeep') : 'sk-...'}">
              ${c.hasKey ? `<button class="btn btn-sm" id="ai-clear-key" type="button" style="margin-top:8px">${t('ai.clear_key')}</button>` : ''}
            </div>
          </div>
          <div class="kv-row">
            <div><div class="k">${t('ai.enabled')}</div><div class="d">${t('ai.enabled_hint')}</div></div>
            <label class="switch"><input type="checkbox" id="ai-enabled" ${c.enabled || firstCustom ? 'checked' : ''}><span class="slider"></span></label>
          </div>
          <div style="display:flex;gap:10px;margin-top:16px;flex-wrap:wrap;align-items:center">
            <button class="btn btn-primary" id="ai-save" type="button">${t('ai.save')}</button>
            <button class="btn" id="ai-test" type="button">${t('ai.test')}</button>
            <span id="ai-test-out" style="font-size:12.5px;color:var(--text-3);word-break:break-all"></span>
          </div>
        </div>

        <div style="margin-top:18px;padding:14px 16px;background:var(--bg-hover);border-radius:9px;font-size:12px;color:var(--text-2);line-height:1.9">
          <b>${t('ai.scenarios_all_title')}</b><br>
          ${t('ai.write')} · ${t('ai.polish')}/${t('ai.expand')}/${t('ai.shorten')}/${t('ai.fix_grammar')} · ${t('ai.suggest_subjects')} · ${t('ai.translate')} · ${t('ai.analyze')} · ${t('ai.smart_replies')} · ${t('ai.extract_event')} · ${t('ai.security_check')} · ${t('ai.ask_btn')} · ${t('ai.digest_btn')} · ${t('filters.ai_gen')} · ${t('tpl.ai_gen')} · ${t('spam.ai_title')}<br>
          ${t('ai.baseUrlHint')} · OpenAI / DeepSeek / Moonshot / GLM / Ollama（${esc('OpenAI-compatible')}）
        </div>
      </div>
    </div>`;

  const syncModeUI = () => {
    el.querySelectorAll('[data-ai-mode]').forEach(btn => {
      const active = btn.dataset.aiMode === selectedMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    el.querySelector('#ai-global-panel').style.display = selectedMode === 'global' ? 'block' : 'none';
    el.querySelector('#ai-custom-panel').style.display = selectedMode === 'custom' ? 'block' : 'none';
  };
  el.querySelectorAll('[data-ai-mode]').forEach(btn => btn.addEventListener('click', () => {
    selectedMode = btn.dataset.aiMode;
    syncModeUI();
  }));

  el.querySelector('#ai-goto-admin')?.addEventListener('click', () => {
    location.hash = '#/admin/ai';
  });

  el.querySelector('#ai-save-global').addEventListener('click', async () => {
    try {
      await API.put('/ai/config', { mode: 'global' });
      toast(t('ai.saved_global'), 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  });

  el.querySelector('#ai-test-global')?.addEventListener('click', async () => {
    const out = el.querySelector('#ai-global-out');
    out.textContent = t('ai.testing');
    out.style.color = 'var(--text-3)';
    try {
      await API.put('/ai/config', { mode: 'global' });
      const res = await API.post('/ai/test');
      out.textContent = `✓ ${t('ai.test_ok')} · ${res.model || ''} · ${t('ai.test_latency', { ms: res.latencyMs ?? 0 })}`;
      out.style.color = 'var(--success)';
    } catch (e) {
      out.textContent = '✗ ' + e.message;
      out.style.color = 'var(--danger)';
    }
  });

  const currentCustomPayload = (keyValue) => ({
    mode: 'custom',
    baseUrl: el.querySelector('#ai-url').value,
    model: el.querySelector('#ai-model').value,
    apiKey: keyValue === undefined ? el.querySelector('#ai-key').value : keyValue,
    enabled: el.querySelector('#ai-enabled').checked,
  });
  const saveCustomConfig = () => API.put('/ai/config', currentCustomPayload());

  // 选择预设：自动填入接口地址 + 模型（不碰 API Key）；custom 保持手动输入
  el.querySelector('#ai-provider').addEventListener('change', (e) => {
    const p = AI_PRESETS.find(x => x.id === e.target.value);
    if (!p || p.id === 'custom') return;
    el.querySelector('#ai-url').value = p.baseUrl;
    el.querySelector('#ai-model').value = p.model;
  });

  const saveCustom = async () => {
    try {
      await saveCustomConfig();
      toast(t('ai.saved'), 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  };
  el.querySelector('#ai-save').addEventListener('click', saveCustom);
  el.querySelector('#ai-key').addEventListener('keydown', e => { if (e.key === 'Enter') saveCustom(); });

  // 获取模型列表（仅测用户自定义配置）
  el.querySelector('#ai-models-btn').addEventListener('click', async () => {
    const out = el.querySelector('#ai-models-out');
    const btn = el.querySelector('#ai-models-btn');
    out.textContent = t('ai.models_loading');
    out.style.color = 'var(--text-3)';
    btn.disabled = true;
    try {
      await saveCustomConfig();
      const res = await API.get('/ai/models?scope=custom');
      const list = Array.isArray(res.models) ? res.models : [];
      el.querySelector('#ai-models').innerHTML = list.map(id => `<option value="${esc(id)}"></option>`).join('');
      out.textContent = t('ai.models_ok', { count: list.length });
      out.style.color = 'var(--success)';
    } catch (e) {
      out.textContent = '✗ ' + t('ai.models_fail') + '：' + e.message;
      out.style.color = 'var(--danger)';
    } finally {
      btn.disabled = false;
    }
  });

  // 清除已保存的个人 Key（apiKey: null）
  const clearBtn = el.querySelector('#ai-clear-key');
  if (clearBtn) {
    clearBtn.addEventListener('click', async () => {
      if (!confirm(t('ai.clear_confirm'))) return;
      try {
        await API.put('/ai/config', currentCustomPayload(null));
        toast(t('ai.cleared'), 'ok');
        renderSection();
      } catch (e) { toast(e.message, 'err'); }
    });
  }

  el.querySelector('#ai-test').addEventListener('click', async () => {
    const out = el.querySelector('#ai-test-out');
    out.textContent = t('ai.testing');
    out.style.color = 'var(--text-3)';
    try {
      await saveCustomConfig();
      const res = await API.post('/ai/test', { mode: 'custom' });
      out.textContent = `✓ ${t('ai.test_ok')} · ${res.model || ''} · ${t('ai.test_latency', { ms: res.latencyMs ?? 0 })} · ${t('ai.test_endpoint')}: ${res.endpoint || ''}`;
      out.style.color = 'var(--success)';
    } catch (e) {
      out.textContent = '✗ ' + e.message;
      out.style.color = 'var(--danger)';
    }
  });
}

// ---------- 邮件模板 ----------
async function templatesView(el) {
  const r = await API.get('/templates');
  const srcName = { manual: t('tpl.source_manual'), import: t('tpl.source_import'), ai: t('tpl.source_ai') };
  el.innerHTML = `
    <div class="card"><div class="card-head">
      <h3>${t('tpl.title')}（${r.templates.length}）</h3>
      <div style="display:flex;gap:8px">
        <button class="btn btn-sm" id="t-import">${icon('download')} ${t('tpl.import')}</button>
        <button class="btn btn-primary btn-sm" id="t-new">${icon('plus')} ${t('tpl.new')}</button>
      </div>
    </div><div class="card-body">
      <p style="font-size:12.5px;color:var(--text-2);margin:-4px 0 14px">${t('tpl.sub')}</p>
      <div class="ai-tools">
        <div class="ai-actions">
          <input class="input ai-instruction" id="ta-desc" placeholder="${esc(t('tpl.ai_ph'))}" aria-label="${t('tpl.ai_gen')}" maxlength="2000">
          <button class="btn btn-sm ai-action" id="t-ai">${t('tpl.ai_gen')}</button>
        </div>
        <div id="ta-status" role="status" class="field-hint"></div>
      </div>
      ${r.templates.length ? `<div class="table-wrap"><table class="table">
        <thead><tr><th>${t('tpl.name')}</th><th>${t('compose.subject')}</th><th>${t('tpl.source')}</th><th>${t('tpl.html')}</th><th>${t('dom.created_at')}</th><th></th></tr></thead>
        <tbody>${r.templates.map(x => `
          <tr>
            <td><b>${esc(x.name)}</b></td>
            <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(x.subject || '-')}</td>
            <td><span class="badge ${x.source === 'ai' ? 'badge-blue' : x.source === 'import' ? 'badge-amber' : ''}">${srcName[x.source] || x.source}</span></td>
            <td>${fmtBytes(x.size || 0)}</td>
            <td style="font-size:12px">${fmtFull(x.updated_at)}</td>
            <td style="white-space:nowrap">
              <button class="btn btn-sm" data-tedit="${x.id}">${t('tpl.edit')}</button>
              <button class="btn btn-sm btn-ghost" data-tdel="${x.id}">${icon('trash')}</button>
            </td>
          </tr>`).join('')}</tbody>
      </table></div>` : `<div class="empty-state">${icon('mail')}<div>${t('tpl.none')}</div></div>`}
    </div></div>`;

  el.querySelector('#t-new').addEventListener('click', () => templateEditor(null));
  el.querySelector('#t-import').addEventListener('click', () => templateImport());
  el.querySelector('#t-ai').addEventListener('click', () => templateAI(el));
  el.querySelectorAll('[data-tedit]').forEach(b => b.addEventListener('click', async () => {
    const x = (await API.get('/templates/' + b.dataset.tedit)).template;
    templateEditor(x);
  }));
  el.querySelectorAll('[data-tdel]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm(t('tpl.del_confirm'))) return;
    await API.del('/templates/' + b.dataset.tdel);
    toast(t('tpl.deleted'), 'ok');
    renderSection();
  }));
}

function templateEditor(tpl) {
  const m = modal({
    title: tpl ? t('tpl.edit') : t('tpl.new'),
    wide: true,
    body: `
      <div class="form-row">
        <div class="field"><label>${t('tpl.name')}</label><input class="input" id="te-name" value="${esc(tpl?.name || '')}" placeholder="${t('tpl.name_ph')}"></div>
        <div class="field"><label>${t('tpl.subject')}</label><input class="input" id="te-subject" value="${esc(tpl?.subject || '')}"></div>
      </div>
      <div class="field"><label>${t('tpl.html')}</label><textarea class="input" id="te-html" style="min-height:260px;font-family:ui-monospace,monospace;font-size:12px">${esc(tpl?.html || '<div style="font-family:sans-serif;max-width:640px;margin:auto">\n  <h2 style="color:#4f6ef7">标题</h2>\n  <p>正文内容…</p>\n</div>')}</textarea></div>`,
    footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="te-save">${t('contacts.save')}</button>`,
  });
  m.el.querySelector('#te-save').addEventListener('click', async () => {
    const body = {
      name: m.el.querySelector('#te-name').value.trim(),
      subject: m.el.querySelector('#te-subject').value.trim(),
      html: m.el.querySelector('#te-html').value,
    };
    if (!body.name) return toast(t('tpl.name') + ' ✓', 'err');
    try {
      if (tpl) await API.put('/templates/' + tpl.id, body);
      else await API.post('/templates', body);
      m.close();
      toast(t('tpl.saved'), 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  });
}

function templateImport() {
  const m = modal({
    title: t('tpl.import'),
    body: `
      <div class="field"><label>${t('tpl.name')}</label><input class="input" id="ti-name" placeholder="${t('tpl.name_ph')}"></div>
      <div class="field"><label>${t('tpl.import_paste')}</label><textarea class="input" id="ti-html" style="min-height:200px;font-family:ui-monospace,monospace;font-size:12px" placeholder="<!DOCTYPE html>…"></textarea></div>
      <div class="field"><label>${t('tpl.import_file')}</label><input type="file" id="ti-file" accept=".html,.htm" class="input" style="padding:7px"></div>`,
    footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="ti-go">${t('tpl.import_go')}</button>`,
  });
  m.el.querySelector('#ti-file').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      m.el.querySelector('#ti-html').value = reader.result;
      if (!m.el.querySelector('#ti-name').value) m.el.querySelector('#ti-name').value = f.name.replace(/\.html?$/i, '');
    };
    reader.readAsText(f);
  });
  m.el.querySelector('#ti-go').addEventListener('click', async () => {
    try {
      await API.post('/templates/import', {
        name: m.el.querySelector('#ti-name').value.trim(),
        html: m.el.querySelector('#ti-html').value,
      });
      m.close();
      toast(t('tpl.saved'), 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  });
}

async function templateAI(el) {
  const btn = el.querySelector('#t-ai');
  const status = el.querySelector('#ta-status');
  const description = el.querySelector('#ta-desc').value.trim();
  if (!description) return el.querySelector('#ta-desc').focus();
  btn.disabled = true;
  status.textContent = t('ai.generating');
  try {
    const r = await API.post('/ai/template', { description });
    await API.post('/templates', { name: r.name || (t('tpl.ai_gen') + ' ' + new Date().toLocaleString()), subject: r.name || '', html: r.html, source: 'ai' });
    toast(t('tpl.saved'), 'ok');
    if (btn.isConnected) renderSection();
  } catch (e) {
    status.textContent = e.message;
    btn.disabled = false;
  }
}

// ---------- 个人资料 ----------
function profileView(el) {
  const u = API.user || {};
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${t('profile.card')}</h3></div><div class="card-body">
      <div class="field"><label>${t('profile.address')}</label><input class="input" value="${esc(u.address)}" disabled style="opacity:.6"></div>
      <div class="field"><label>${t('profile.display')}</label><input class="input" id="p-name" value="${esc(u.displayName || '')}"></div>
      <div class="field"><label>${t('profile.signature')}</label><textarea class="input" id="p-sig" style="min-height:90px">${esc(u.signature || '')}</textarea></div>
      <button class="btn btn-primary" id="p-save">${t('profile.save')}</button>
    </div></div>
    <div class="card" style="margin-top:16px"><div class="card-head"><h3>${t('profile.pwd_card')}</h3></div><div class="card-body">
      <div class="form-row">
        <div class="field"><label>${t('profile.cur_pwd')}</label><input class="input" type="password" id="p-cur"></div>
        <div class="field"><label>${t('profile.new_pwd')}</label><input class="input" type="password" id="p-new"></div>
      </div>
      <button class="btn" id="p-chpwd">${t('profile.pwd_btn')}</button>
    </div></div>`;
  el.querySelector('#p-save').addEventListener('click', async () => {
    try {
      await API.put('/profile', {
        displayName: el.querySelector('#p-name').value,
        signature: el.querySelector('#p-sig').value,
      });
      API.user.displayName = el.querySelector('#p-name').value;
      API.user.signature = el.querySelector('#p-sig').value;
      localStorage.setItem('om_user', JSON.stringify(API.user));
      toast(t('profile.saved'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
  });
  el.querySelector('#p-chpwd').addEventListener('click', async () => {
    try {
      await API.post('/auth/password', { current: el.querySelector('#p-cur').value, next: el.querySelector('#p-new').value });
      toast(t('profile.pwd_ok'), 'ok');
      el.querySelector('#p-cur').value = ''; el.querySelector('#p-new').value = '';
    } catch (e) { toast(e.message, 'err'); }
  });
}

// ---------- 安全 ----------
async function securityView(el) {
  const [sess, me] = await Promise.all([API.get('/auth/sessions'), API.get('/auth/me')]);
  const totpEnabled = me.user.totpEnabled;
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${icon('shield')} ${t('sec.2fa')}</h3></div><div class="card-body">
      <div class="kv-row">
        <div><div class="k">${totpEnabled ? t('sec.2fa_on') : t('sec.2fa_off')}</div>
        <div class="d">${totpEnabled ? t('sec.2fa_on_d') : t('sec.2fa_off_d')}</div></div>
        <button class="btn ${totpEnabled ? 'btn-danger' : 'btn-primary'}" id="tw">${totpEnabled ? t('sec.disable') : t('sec.enable')}</button>
      </div>
    </div></div>
    <div class="card" style="margin-top:16px"><div class="card-head"><h3>${t('sec.sessions', { n: sess.sessions.length })}</h3><button class="btn btn-sm btn-danger" id="revoke-all">${t('sec.revoke_others')}</button></div>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>${t('common.unknown')}</th><th>IP</th><th>${t('audit.time')}</th><th>${t('filters.status')}</th><th></th></tr></thead>
        <tbody>
          ${sess.sessions.map(s => `
            <tr>
              <td style="max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(s.user_agent)}">${esc(deviceName(s.user_agent))}</td>
              <td>${esc(s.ip || '-')}</td>
              <td>${fmtFull(s.last_seen)}</td>
              <td>${s.current ? `<span class="badge badge-green">${t('sec.current')}</span>` : `<span class="badge">${t('sec.active')}</span>`}</td>
              <td>${s.current ? '' : `<button class="btn btn-sm btn-ghost" data-revoke="${s.id}">${icon('x')}</button>`}</td>
            </tr>`).join('')}
        </tbody>
      </table></div>
    </div>`;

  el.querySelector('#tw').addEventListener('click', () => totpEnabled ? disable2fa() : enable2faFlow());
  el.querySelectorAll('[data-revoke]').forEach(b => b.addEventListener('click', async () => {
    await API.del('/auth/sessions/' + b.dataset.revoke);
    toast(t('sec.revoked'), 'ok');
    renderSection();
  }));
  el.querySelector('#revoke-all').addEventListener('click', async () => {
    for (const s of sess.sessions.filter(x => !x.current)) {
      await API.del('/auth/sessions/' + s.id).catch(() => {});
    }
    toast(t('sec.all_revoked'), 'ok');
    renderSection();
  });
}

function deviceName(ua) {
  if (!ua) return t('common.unknown');
  if (/iphone/i.test(ua)) return 'iPhone';
  if (/ipad/i.test(ua)) return 'iPad';
  if (/android/i.test(ua)) return 'Android';
  if (/macintosh/i.test(ua)) return 'Mac';
  if (/windows/i.test(ua)) return 'Windows';
  if (/linux/i.test(ua)) return 'Linux';
  if (/thunderbird/i.test(ua)) return 'Thunderbird';
  return ua.slice(0, 40);
}

async function enable2faFlow() {
  const r = await API.post('/auth/2fa/setup');
  const m = modal({
    title: t('sec.enable'),
    body: `
      <p style="font-size:13px;color:var(--text-2);margin-bottom:14px">${t('sec.scan')}</p>
      <div style="text-align:center;margin-bottom:14px"><div class="qr-box"><img src="/api/auth/2fa/qr.svg?_=${Date.now()}" width="180" height="180" alt="QR"></div></div>
      <div class="otp-secret">${esc(r.secret)}</div>
      <p style="font-size:13px;color:var(--text-2);margin:14px 0">${t('sec.enter_code')}</p>
      <input class="input" id="tw-code" maxlength="6" inputmode="numeric" style="text-align:center;font-size:18px;letter-spacing:6px;font-family:ui-monospace,monospace" placeholder="000000">`,
    footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="tw-ok">${t('sec.confirm')}</button>`,
  });
  m.el.querySelector('#tw-ok').addEventListener('click', async () => {
    try {
      await API.post('/auth/2fa/enable', { code: m.el.querySelector('#tw-code').value });
      m.close();
      toast(t('sec.enable') + ' ✓', 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  });
}

async function disable2fa() {
  const code = prompt(t('sec.disable_prompt'));
  if (!code) return;
  try {
    await API.post('/auth/2fa/disable', { code });
    toast(t('sec.disable') + ' ✓', 'ok');
    renderSection();
  } catch (e) { toast(e.message, 'err'); }
}

// ---------- POP3 / IMAP / SMTP / Exchange / CardDAV 服务配置与授权码 ----------
async function servicesView(el) {
  const r = await API.get('/services/config');
  const p = r.prefs;
  const ep = r.endpoints;
  const copyRow = (label, value) => {
    const isLong = String(value || '').length > 26 || /^https?:\/\//i.test(String(value || ''));
    return `
    <div class="svc-kv ${isLong ? 'svc-kv-stack' : ''}">
      <span class="svc-kv-label">${esc(label)}</span>
      <span class="svc-kv-val">
        <code title="${esc(value)}">${esc(value)}</code>
        <button class="copy-btn" type="button" data-copy="${esc(value)}" title="${t('dom.copy')}">${icon('copy')}</button>
      </span>
    </div>`;
  };

  const card = (id, title, desc, checked, rows, ic = 'server') => `
    <div class="svc-card">
      <div class="svc-head">
        <div class="svc-head-main">
          <span class="svc-icon">${icon(ic)}</span>
          <div class="svc-head-text">
            <h4>${esc(title)}</h4>
            <div class="svc-desc">${esc(desc)}</div>
          </div>
        </div>
        <label class="switch"><input type="checkbox" data-svc="${id}" ${checked ? 'checked' : ''}><span class="slider"></span></label>
      </div>
      ${rows}
    </div>`;

  const scopeLabels = { all: t('svc.scope_all'), imap: 'IMAP', pop3: 'POP3', smtp: 'SMTP', exchange: 'Exchange', carddav: 'CardDAV' };
  const formatScopes = (s) => (s === 'all' || !s)
    ? `<span class="badge badge-blue">${esc(scopeLabels.all)}</span>`
    : s.split(',').map(k => `<span class="badge">${esc(scopeLabels[k] || k.toUpperCase())}</span>`).join(' ');

  el.innerHTML = `
    <div class="card">
      <div class="card-head"><h3>${icon('server')} ${t('svc.title')}</h3><span class="badge badge-blue">${esc(r.username)}</span></div>
      <div class="card-body">
        <p style="font-size:12.5px;color:var(--text-2);margin:0 0 12px">${t('svc.sub')}</p>
        <div class="svc-grid">
          ${card('imapEnabled', 'IMAP / IMAPS', t('svc.imap_desc'), p.imapEnabled,
            copyRow(t('svc.host'), ep.imap.host) +
            copyRow(t('svc.ssl_port'), String(ep.imap.sslPort)) +
            copyRow(t('svc.starttls_port'), String(ep.imap.port)) +
            copyRow(t('svc.user'), r.username), 'inbox')}
          ${card('pop3Enabled', 'POP3 / POP3S', t('svc.pop3_desc'), p.pop3Enabled,
            copyRow(t('svc.host'), ep.pop3.host) +
            copyRow(t('svc.ssl_port'), String(ep.pop3.sslPort)) +
            copyRow(t('svc.starttls_port'), String(ep.pop3.port)) +
            copyRow(t('svc.user'), r.username), 'download')}
          ${card('smtpEnabled', 'SMTP / SMTPS', t('svc.smtp_desc'), p.smtpEnabled,
            copyRow(t('svc.host'), ep.smtp.host) +
            copyRow(t('svc.ssl_port'), String(ep.smtp.sslPort)) +
            copyRow(t('svc.starttls_port'), String(ep.smtp.port)) +
            copyRow(t('svc.user'), r.username), 'send')}
          ${card('exchangeEnabled', 'Exchange', t('svc.exchange_desc'), p.exchangeEnabled,
            copyRow(t('svc.host'), ep.exchange.host) +
            copyRow(t('svc.autodiscover'), ep.exchange.autodiscoverUrl) +
            copyRow(t('svc.activesync'), ep.exchange.activesyncUrl) +
            copyRow(t('svc.autoconfig'), ep.exchange.autoconfigUrl), 'server')}
          ${card('carddavEnabled', 'CardDAV', t('svc.carddav_desc'), p.carddavEnabled,
            copyRow(t('svc.carddav_url'), ep.carddav.url) +
            copyRow(t('svc.carddav_ab'), ep.carddav.addressbookUrl) +
            copyRow(t('svc.user'), r.username), 'users')}
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head"><h3>${icon('key')} ${t('svc.keys_title')}（${r.keys.length}）</h3></div>
      <div class="card-body">
        <p style="font-size:12.5px;color:var(--text-2);margin:0 0 12px">${t('svc.keys_sub')}</p>
        <div class="kv-row" style="margin-bottom:14px">
          <div><div class="k">${t('svc.require_key')}</div><div class="d">${t('svc.require_key_d')}</div></div>
          <label class="switch"><input type="checkbox" data-svc="requireAppPassword" ${p.requireAppPassword ? 'checked' : ''}><span class="slider"></span></label>
        </div>
        <form id="svc-key-form" style="padding:14px;background:var(--bg-hover);border-radius:10px;margin-bottom:16px">
          <div class="form-row">
            <div class="field" style="flex:1;margin-bottom:0">
              <label for="sk-label">${t('svc.key_label')}</label>
              <input class="input" id="sk-label" required maxlength="60" placeholder="${esc(t('svc.key_label_ph'))}">
            </div>
            <div style="display:flex;align-items:flex-end">
              <button class="btn btn-primary" type="submit">${icon('key')} ${t('svc.key_gen')}</button>
            </div>
          </div>
          <div style="margin-top:10px">
            <div style="font-size:12px;color:var(--text-2)">${t('svc.key_scopes')}</div>
            <div class="scope-chips">
              <label class="scope-chip"><input type="checkbox" name="scope" value="imap" checked> IMAP</label>
              <label class="scope-chip"><input type="checkbox" name="scope" value="pop3" checked> POP3</label>
              <label class="scope-chip"><input type="checkbox" name="scope" value="smtp" checked> SMTP</label>
              <label class="scope-chip"><input type="checkbox" name="scope" value="exchange" checked> Exchange</label>
              <label class="scope-chip"><input type="checkbox" name="scope" value="carddav" checked> CardDAV</label>
            </div>
          </div>
        </form>

        ${r.keys.length ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>${t('svc.key_label')}</th><th>${t('svc.key_prefix')}</th><th>${t('svc.key_scopes')}</th><th>${t('svc.key_last_used')}</th><th>${t('dom.created_at')}</th><th></th></tr></thead>
          <tbody>${r.keys.map(k => `
            <tr>
              <td><b>${esc(k.label)}</b></td>
              <td><code>${esc(k.key_prefix)}-****-****-****</code></td>
              <td>${formatScopes(k.scopes)}</td>
              <td style="font-size:12px;color:var(--text-2)">${k.last_used_at ? `${fmtFull(k.last_used_at)}${k.last_used_protocol ? ` · ${esc(k.last_used_protocol.toUpperCase())}` : ''}` : t('svc.key_never')}</td>
              <td style="font-size:12px">${fmtFull(k.created_at)}</td>
              <td><button class="btn btn-sm btn-danger" data-revoke-key="${k.id}" data-key-name="${esc(k.label)}">${t('svc.key_revoke')}</button></td>
            </tr>`).join('')}</tbody>
        </table></div>` : `<div class="empty-state">${icon('key')}<div>${t('svc.key_none')}</div></div>`}
      </div>
    </div>`;

  el.querySelectorAll('[data-copy]').forEach(btn => btn.addEventListener('click', async () => {
    try { await copyText(btn.dataset.copy); toast(t('dom.copied'), 'ok'); }
    catch { toast(t('dom.copy_fail'), 'err'); }
  }));

  el.querySelectorAll('[data-svc]').forEach(chk => chk.addEventListener('change', async () => {
    const key = chk.dataset.svc;
    chk.disabled = true;
    try {
      await API.put('/services/config', { [key]: chk.checked });
      toast(t('svc.saved'), 'ok');
    } catch (e) {
      chk.checked = !chk.checked;
      toast(e.message, 'err');
    } finally { chk.disabled = false; }
  }));

  el.querySelector('#svc-key-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const label = el.querySelector('#sk-label').value.trim();
    const scopes = [...el.querySelectorAll('input[name="scope"]:checked')].map(x => x.value);
    if (!label) return toast(t('svc.key_label_ph'), 'err');
    if (!scopes.length) return toast(t('svc.key_scopes'), 'err');
    try {
      const created = await API.post('/services/keys', { label, scopes });
      const m = modal({
        title: t('svc.key_created_title'),
        body: `
          <p style="font-size:13px;color:var(--text-2);margin-bottom:14px">${t('svc.key_once_warn')}</p>
          <div class="otp-secret" style="margin-bottom:14px">${esc(created.key)}</div>
          <div style="text-align:center"><button class="btn btn-primary" id="sk-copy-once" type="button">${icon('copy')} ${t('dom.copy_all')}</button></div>`,
        footer: `<button class="btn" data-close>${t('dom.close')}</button>`,
        onClose: () => renderSection(),
      });
      m.el.querySelector('#sk-copy-once').addEventListener('click', async () => {
        try { await copyText(created.key); toast(t('dom.copied'), 'ok'); }
        catch { toast(t('dom.copy_fail'), 'err'); }
      });
    } catch (err) { toast(err.message, 'err'); }
  });

  el.querySelectorAll('[data-revoke-key]').forEach(btn => btn.addEventListener('click', async () => {
    if (!confirm(t('svc.key_revoke_confirm', { name: btn.dataset.keyName }))) return;
    try {
      await API.del('/services/keys/' + btn.dataset.revokeKey);
      toast(t('svc.key_revoked'), 'ok');
      renderSection();
    } catch (err) { toast(err.message, 'err'); }
  }));
}

// ---------- 过滤规则 ----------
async function filtersView(el) {
  const [flr, fld] = await Promise.all([API.get('/filters'), API.get('/folders')]);
  const folders = fld.folders;
  const fieldName = { from: t('filters.f_from'), to: t('filters.f_to'), subject: t('filters.f_subject') };
  const actionName = { move_to: t('filters.a_move'), mark_read: t('filters.a_read'), star: t('filters.a_star'), mark_junk: t('filters.a_junk') };
  const opName = { contains: t('filters.contains'), starts_with: t('filters.starts'), equals: t('filters.equals') };
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${t('filters.card')}</h3><button class="btn btn-primary btn-sm" id="f-new">${icon('plus')} ${t('filters.new')}</button></div>
      <div class="card-body" style="padding-bottom:8px">
        <div class="ai-tools" style="margin:0 0 12px">
          <div class="ai-actions">
            <input class="input ai-instruction" id="fa-desc" placeholder="${esc(t('filters.ai_ph'))}" maxlength="800">
            <button type="button" class="btn btn-sm ai-action" id="f-ai">${icon('sparkles')} ${t('filters.ai_gen')}</button>
          </div>
          <div id="fa-status" role="status" class="field-hint"></div>
        </div>
      </div>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>${t('filters.name')}</th><th>${t('filters.cond')}</th><th>${t('filters.action')}</th><th>${t('filters.status')}</th><th></th></tr></thead>
        <tbody>
          ${flr.filters.length ? flr.filters.map(f => `
            <tr>
              <td><b>${esc(f.name)}</b></td>
              <td>${fieldName[f.field]} ${opName[f.operator]}「${esc(f.value)}」</td>
              <td>${actionName[f.action] || f.action}${f.action === 'move_to' && f.folder_id ? ': ' + esc(folders.find(x => x.id === f.folder_id)?.name || '?') : ''}</td>
              <td><span class="badge ${f.enabled ? 'badge-green' : ''}">${f.enabled ? t('filters.on') : t('filters.off')}</span></td>
              <td style="white-space:nowrap">
                <button class="btn btn-sm btn-ghost" data-toggle="${f.id}">${f.enabled ? t('filters.disable') : t('filters.enable')}</button>
                <button class="btn btn-sm btn-ghost" data-del="${f.id}">${icon('trash')}</button>
              </td>
            </tr>`).join('') : `<tr><td colspan="5"><div class="empty-state">${icon('mail')}<div>${t('filters.none')}</div></div></td></tr>`}
        </tbody>
      </table></div>
    </div>`;
  el.querySelector('#f-new').addEventListener('click', () => newFilter(folders));
  const aiBtn = el.querySelector('#f-ai');
  const aiDesc = el.querySelector('#fa-desc');
  const aiStatus = el.querySelector('#fa-status');
  const runAiFilter = async () => {
    const desc = aiDesc.value.trim();
    if (!desc) return aiDesc.focus();
    aiBtn.disabled = true;
    aiStatus.textContent = t('ai.generating');
    aiStatus.style.color = 'var(--text-3)';
    try {
      const res = await API.post('/ai/filter-rule', { description: desc, lang: getLocale() });
      aiStatus.textContent = res.rule?.explanation || '';
      aiStatus.style.color = 'var(--success)';
      newFilter(folders, res.rule);
    } catch (e) {
      aiStatus.textContent = e.message;
      aiStatus.style.color = 'var(--danger)';
    } finally {
      aiBtn.disabled = false;
    }
  };
  aiBtn.addEventListener('click', runAiFilter);
  aiDesc.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); runAiFilter(); } });
  el.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    await API.del('/filters/' + b.dataset.del);
    toast(t('contacts.deleted'), 'ok');
    renderSection();
  }));
  el.querySelectorAll('[data-toggle]').forEach(b => b.addEventListener('click', async () => {
    const f = flr.filters.find(x => x.id === parseInt(b.dataset.toggle));
    await API.put('/filters/' + f.id, { enabled: !f.enabled });
    renderSection();
  }));
}

function newFilter(folders, preset = null) {
  const initAction = preset?.action || 'move_to';
  const m = modal({
    title: t('filters.new_title'),
    body: `
      ${preset?.explanation ? `<div class="field-hint" style="margin:0 0 12px;padding:8px 11px;border-radius:8px;background:var(--primary-soft);color:var(--primary)">${esc(preset.explanation)}</div>` : ''}
      <div class="field"><label>${t('filters.rulename')}</label><input class="input" id="nf-name" placeholder="${t('filters.rulename_ph')}" value="${esc(preset?.name || '')}"></div>
      <div class="form-row">
        <div class="field"><label>${t('filters.field')}</label><select class="input" id="nf-field">
          <option value="from" ${preset?.field === 'from' ? 'selected' : ''}>${t('filters.f_from')}</option>
          <option value="to" ${preset?.field === 'to' ? 'selected' : ''}>${t('filters.f_to')}</option>
          <option value="subject" ${preset?.field === 'subject' ? 'selected' : ''}>${t('filters.f_subject')}</option>
        </select></div>
        <div class="field"><label>${t('filters.match')}</label><select class="input" id="nf-op">
          <option value="contains" ${preset?.operator === 'contains' ? 'selected' : ''}>${t('filters.contains')}</option>
          <option value="starts_with" ${preset?.operator === 'starts_with' ? 'selected' : ''}>${t('filters.starts')}</option>
          <option value="equals" ${preset?.operator === 'equals' ? 'selected' : ''}>${t('filters.equals')}</option>
        </select></div>
      </div>
      <div class="field"><label>${t('filters.value')}</label><input class="input" id="nf-value" placeholder="newsletter@example.com" value="${esc(preset?.value || '')}"></div>
      <div class="field"><label>${t('filters.act')}</label><select class="input" id="nf-action">
        <option value="move_to" ${initAction === 'move_to' ? 'selected' : ''}>${t('filters.a_move')}</option>
        <option value="mark_read" ${initAction === 'mark_read' ? 'selected' : ''}>${t('filters.a_read')}</option>
        <option value="star" ${initAction === 'star' ? 'selected' : ''}>${t('filters.a_star')}</option>
        <option value="mark_junk" ${initAction === 'mark_junk' ? 'selected' : ''}>${t('filters.a_junk')}</option>
      </select></div>
      <div class="field" id="nf-folder-row" style="display:${initAction === 'move_to' ? 'block' : 'none'}"><label>${t('filters.target')}</label><select class="input" id="nf-folder">
        ${folders.map(f => `<option value="${f.id}" ${Number(preset?.folderId) === f.id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
      </select></div>`,
    footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="nf-ok">${t('filters.create')}</button>`,
  });
  const act = m.el.querySelector('#nf-action');
  act.addEventListener('change', () => {
    m.el.querySelector('#nf-folder-row').style.display = act.value === 'move_to' ? 'block' : 'none';
  });
  m.el.querySelector('#nf-ok').addEventListener('click', async () => {
    try {
      await API.post('/filters', {
        name: m.el.querySelector('#nf-name').value || t('filters.unnamed'),
        field: m.el.querySelector('#nf-field').value,
        operator: m.el.querySelector('#nf-op').value,
        value: m.el.querySelector('#nf-value').value,
        action: act.value,
        folderId: act.value === 'move_to' ? parseInt(m.el.querySelector('#nf-folder').value) : null,
      });
      m.close();
      toast(t('filters.create') + ' ✓', 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  });
}

// ---------- 黑名单 ----------
async function blacklistView(el) {
  const r = await API.get('/antispam');
  const list = (path, title, entries) => `
    <div class="card" style="margin-top:16px"><div class="card-head"><h3>${t(title)} · ${entries.length}</h3></div><div class="card-body">
      <form class="ai-actions" data-path="${path}">
        <input class="input ai-instruction" required maxlength="254" placeholder="${esc(t('blacklist.ph'))}" aria-label="${t(title)}">
        <button class="btn btn-primary">${t('blacklist.add')}</button>
      </form>
      ${entries.map(e => `<div class="kv-row">
        <code>${esc(e.pattern)}</code>
        <button class="btn btn-sm btn-ghost" data-remove="${path}/${e.id}" aria-label="${t('mail.delete')}">${icon('trash')} ${t('mail.delete')}</button>
      </div>`).join('')}
    </div></div>`;
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${icon('shield')} ${t('spam.title')}</h3></div>
      <div class="card-body">
        <div class="field">
          <label for="spam-level">${t('spam.level')}</label>
          <select class="input" id="spam-level" ${r.enabled ? '' : 'disabled'}>
            ${Object.entries(r.thresholds).map(([level, score]) => `<option value="${level}" ${level === r.level ? 'selected' : ''}>${t('spam.' + level)} · ≥ ${score}</option>`).join('')}
          </select>
        </div>
        <p class="field-hint">${t(r.enabled ? 'spam.hint' : 'spam.disabled')}</p>
        <p class="field-hint">${t('spam.rules')}</p>
        <div class="kv-row" style="margin-top:12px">
          <div>
            <div class="k" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">${icon('sparkles')} ${t('spam.ai_title')}
              <span class="badge ${r.globalAiAntispam ? 'badge-green' : ''}">${r.globalAiAntispam ? t('admin_ai.antispam_on') : t('admin_ai.antispam_off')}</span>
            </div>
            <div class="d">${r.globalAiAntispam
              ? esc(t('spam.ai_on_desc', { model: r.globalAiModel || 'AI', mode: t('admin_ai.mode_' + (r.globalAiAntispamMode || 'balanced')) }))
              : esc(t('spam.ai_off_desc'))}</div>
          </div>
          <label class="switch"><input type="checkbox" id="spam-ai-en" ${r.aiSpamEnabled ? 'checked' : ''} ${r.enabled ? '' : 'disabled'}><span class="slider"></span></label>
        </div>
      </div>
    </div>
    ${list('/blacklist', 'blacklist.card', r.blocked)}
    ${list('/trusted-senders', 'spam.trusted', r.trusted)}`;
  el.querySelector('#spam-level').onchange = async e => {
    const select = e.target;
    select.disabled = true;
    try {
      await API.put('/antispam', { level: select.value });
      r.level = select.value;
      toast(t('sys.saved'), 'ok');
    } catch (err) { select.value = r.level; toast(err.message, 'err'); }
    finally { select.disabled = false; }
  };
  el.querySelector('#spam-ai-en').onchange = async e => {
    const chk = e.target;
    chk.disabled = true;
    try {
      await API.put('/antispam', { aiSpamEnabled: chk.checked });
      r.aiSpamEnabled = chk.checked;
      toast(t('sys.saved'), 'ok');
    } catch (err) { chk.checked = r.aiSpamEnabled; toast(err.message, 'err'); }
    finally { chk.disabled = false; }
  };
  el.querySelectorAll('[data-path]').forEach(form => form.onsubmit = async e => {
    e.preventDefault();
    try {
      await API.post(form.dataset.path, { pattern: form.querySelector('input').value });
      renderSection();
    } catch (err) { toast(err.message, 'err'); }
  });
  el.querySelectorAll('[data-remove]').forEach(btn => btn.onclick = async () => {
    try { await API.del(btn.dataset.remove); renderSection(); }
    catch (err) { toast(err.message, 'err'); }
  });
}

// ---------- 语言 ----------
async function languageView(el) {
  const langs = await installedLocales();
  const installed = langs.filter(l => l.installed);
  const available = langs.filter(l => !l.installed);
  const cur = getLocale();
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${t('lang.card')}</h3></div><div class="card-body">
      <p style="font-size:12.5px;color:var(--text-2);margin-bottom:14px">${t('lang.hint')}</p>
      <div class="kv-row" style="font-weight:600">${t('lang.installed')}</div>
      ${installed.map(l => langRow(l, cur)).join('')}
      ${available.length ? `<div class="kv-row" style="font-weight:600">${t('lang.available')}</div>${available.map(l => langRow(l, cur)).join('')}` : ''}
    </div></div>`;

  el.querySelectorAll('[data-setlang]').forEach(b => b.addEventListener('click', async () => {
    const code = b.dataset.setlang;
    const { setLocale: setL } = await import('../i18n.js');
    await setL(code);
    toast(b.dataset.name + ' ✓', 'ok');
    // 整页刷新使框架与当前视图全部应用新语言
    setTimeout(() => location.reload(), 400);
  }));
  el.querySelectorAll('[data-installlang]').forEach(b => b.addEventListener('click', async () => {
    try {
      await API.post('/admin/langs/install', { code: b.dataset.installlang });
      toast(t('lang.installed_ok', { name: b.dataset.name }), 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  }));
}

function langRow(l, cur) {
  const isActive = l.code === cur;
  const actions = !l.installed && API.user?.role === 'admin'
    ? `<button class="btn btn-sm" data-installlang="${l.code}" data-name="${esc(l.name)}">${t('lang.install')}</button>`
    : `<button class="btn btn-sm ${isActive ? 'btn-primary' : ''}" data-setlang="${l.code}" data-name="${esc(l.name)}">${isActive ? '✓' : t('lang.switch')}</button>`;
  return `<div class="kv-row">
    <div><div class="k">${esc(l.name)} <span style="color:var(--text-3);font-weight:400;font-size:11.5px">${l.code}${l.rtl ? ' · RTL' : ''}</span></div></div>
    <div style="display:flex;gap:8px;align-items:center">${actions}</div>
  </div>`;
}
