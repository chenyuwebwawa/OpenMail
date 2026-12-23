// 管理后台：仪表盘 / 用户 / 域名(DKIM+DNS) / 别名 / 黑名单 / 审计 / 系统设置 / 队列（i18n 已接入）
import { API, icon, toast, esc, modal, fmtFull, fmtBytes, avatarHtml, copyText } from '../api.js';
import { t } from '../i18n.js';

let section = 'dashboard';

const ADMIN_SECTIONS = [
  { id: 'dashboard', icon: 'chart', label: 'admin.dash' },
  { id: 'users', icon: 'users', label: 'admin.users' },
  { id: 'domains', icon: 'globe', label: 'admin.domains' },
  { id: 'aliases', icon: 'at', label: 'admin.aliases' },
  { id: 'queue', icon: 'queue', label: 'admin.queue' },
  { id: 'blacklist', icon: 'ban', label: 'admin.blacklist' },
  { id: 'ai', icon: 'sparkles', label: 'admin.ai' },
  { id: 'audit', icon: 'history', label: 'admin.audit' },
  { id: 'storage', icon: 'database', label: 'storage.title' },
  { id: 'update', icon: 'refresh', label: 'update.title', dot: true },
  { id: 'sys', icon: 'sliders', label: 'admin.sys' },
];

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

export async function render(main, route, params) {
  section = ADMIN_SECTIONS.some(s => s.id === params) ? params : 'dashboard';
  const initDef = ADMIN_SECTIONS.find(s => s.id === section) || ADMIN_SECTIONS[0];
  main.innerHTML = `
    <div class="page admin-page">
      <div class="page-head admin-head">
        <div>
          <h2>${t('admin.title')}</h2>
          <div class="sub">${t('admin.sub')}</div>
        </div>
        <div class="admin-head-actions">
          <button class="btn btn-sm admin-menu-trigger" id="adm-menu-btn" type="button">${icon('sliders')} <span id="adm-cur-label">${t(initDef.label)}</span> ${icon('chevronDown')}</button>
          <button class="btn btn-sm" id="adm-refresh" type="button">${icon('refresh')} <span>${t('admin.refresh')}</span></button>
        </div>
      </div>
      <div class="settings-grid admin-grid">
        <div class="settings-nav admin-nav" id="adm-nav">
          ${ADMIN_SECTIONS.map(s => `
            <button type="button" data-s="${s.id}" class="${s.id === section ? 'active' : ''}">
              ${icon(s.icon)}<span>${t(s.label)}</span>${s.dot ? '<span id="update-dot" class="adm-dot"></span>' : ''}
            </button>`).join('')}
        </div>
        <div id="adm-body" style="flex:1;min-width:0;width:100%"></div>
      </div>
    </div>`;

  const switchSection = (next) => {
    section = next;
    main.querySelectorAll('#adm-nav [data-s]').forEach(x => {
      const active = x.dataset.s === section;
      x.classList.toggle('active', active);
      if (active) x.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    });
    const def = ADMIN_SECTIONS.find(s => s.id === section);
    const lbl = main.querySelector('#adm-cur-label');
    if (lbl && def) lbl.textContent = t(def.label);
    renderSection(switchSection);
  };

  main.querySelectorAll('#adm-nav [data-s]').forEach(b => b.addEventListener('click', () => switchSection(b.dataset.s)));
  main.querySelector('#adm-refresh').addEventListener('click', () => renderSection(switchSection));
  main.querySelector('#adm-menu-btn')?.addEventListener('click', () => {
    const m = modal({
      title: t('admin.switch_module'),
      body: `<div class="adm-sheet-grid">
        ${ADMIN_SECTIONS.map(s => `
          <button type="button" class="adm-sheet-item ${s.id === section ? 'active' : ''}" data-pick-sec="${s.id}">
            <span class="asi-ic">${icon(s.icon)}</span>
            <span class="asi-lbl">${t(s.label)}</span>
          </button>`).join('')}
      </div>`,
      footer: `<button class="btn" data-close>${t('dom.close')}</button>`,
    });
    m.el.querySelectorAll('[data-pick-sec]').forEach(b => b.addEventListener('click', () => {
      m.close();
      switchSection(b.dataset.pickSec);
    }));
  });

  renderSection(switchSection);
  API.get('/admin/update').then(info => {
    const dot = main.querySelector('#update-dot');
    if (dot && info.available) dot.textContent = ' ●';
  }).catch(() => {});
}

function renderSection(switchSection) {
  const el = document.getElementById('adm-body');
  el.innerHTML = '<div class="spinner"></div>';
  ({ dashboard: dashView, users: usersView, domains: domainsView, aliases: aliasesView,
     queue: queueView, blacklist: blView, ai: aiAdminView, audit: auditView, storage: storageView, update: updateView, sys: sysView }[section])(el, switchSection);
}

// ---------- 仪表盘 ----------
async function dashView(el, switchSection) {
  const s = await API.get('/admin/stats');
  const maxVal = Math.max(...s.chart.map(c => Math.max(c.sent, c.received)), 1);
  const W = 660, H = 160, pad = 8;
  const bw = (W - pad * 2) / s.chart.length;
  const bars = s.chart.map((c, i) => {
    const hs = (c.sent / maxVal) * (H - 30);
    const hr = (c.received / maxVal) * (H - 30);
    const x = pad + i * bw;
    return `
      <g>
        <title>${c.date} · ${t('dash.sent')} ${c.sent} / ${t('dash.received')} ${c.received}</title>
        <rect x="${x + bw * 0.14}" y="${H - 18 - hs}" width="${bw * 0.3}" height="${Math.max(hs, 1)}" rx="2.5" fill="#4f6ef7"></rect>
        <rect x="${x + bw * 0.5}" y="${H - 18 - hr}" width="${bw * 0.3}" height="${Math.max(hr, 1)}" rx="2.5" fill="#2fb487"></rect>
        ${i % 2 === 0 ? `<text x="${x + bw / 2}" y="${H - 4}" font-size="8.5" fill="#8d95a8" text-anchor="middle">${c.date.slice(5)}</text>` : ''}
      </g>`;
  }).join('');

  el.innerHTML = `
    <div class="stat-grid admin-stat-grid">
      <div class="stat-card" data-jump="users"><div class="label">${icon('users')} ${t('dash.users')}</div><div class="value">${s.users}</div><div class="hint">${t('dash.users_hint')}</div></div>
      <div class="stat-card" data-jump="domains"><div class="label">${icon('globe')} ${t('dash.domains')}</div><div class="value">${s.domains}</div><div class="hint">${t('dash.domains_hint')}</div></div>
      <div class="stat-card"><div class="label">${icon('mail')} ${t('dash.messages')}</div><div class="value">${s.messages}</div><div class="hint">${t('dash.messages_hint')}</div></div>
      <div class="stat-card" data-jump="storage"><div class="label">${icon('archive')} ${t('dash.storage')}</div><div class="value">${fmtBytes(s.storage)}</div><div class="hint">${t('dash.storage_hint')}</div></div>
      <div class="stat-card" data-jump="queue"><div class="label">${icon('send')} ${t('dash.sent_today')}</div><div class="value">${s.sentToday}</div><div class="hint">${t('dash.queue_stat', { q: s.queue, f: s.failed })}</div></div>
      <div class="stat-card"><div class="label">${icon('inbox')} ${t('dash.recv_today')}</div><div class="value">${s.receivedToday}</div><div class="hint">${t('dash.spam_total', { n: s.spam })}</div></div>
    </div>

    <div class="adm-mobile-hub">
      <div class="amh-title">${t('admin.quick_nav')}</div>
      <div class="adm-quick-grid">
        <button type="button" class="aq-card" data-jump="users"><span class="aq-ic">${icon('users')}</span><b>${t('admin.users')}</b><span class="aq-meta">${s.users}</span></button>
        <button type="button" class="aq-card" data-jump="domains"><span class="aq-ic">${icon('globe')}</span><b>${t('admin.domains')}</b><span class="aq-meta">${s.domains}</span></button>
        <button type="button" class="aq-card" data-jump="ai"><span class="aq-ic">${icon('sparkles')}</span><b>${t('admin.ai')}</b></button>
        <button type="button" class="aq-card" data-jump="queue"><span class="aq-ic">${icon('queue')}</span><b>${t('admin.queue')}</b><span class="aq-meta ${s.failed ? 'danger' : ''}">${s.queue}${s.failed ? ` / ${s.failed}!` : ''}</span></button>
        <button type="button" class="aq-card" data-jump="storage"><span class="aq-ic">${icon('database')}</span><b>${t('storage.title')}</b><span class="aq-meta">${fmtBytes(s.storage)}</span></button>
        <button type="button" class="aq-card" data-jump="blacklist"><span class="aq-ic">${icon('ban')}</span><b>${t('admin.blacklist')}</b></button>
        <button type="button" class="aq-card" data-jump="aliases"><span class="aq-ic">${icon('at')}</span><b>${t('admin.aliases')}</b></button>
        <button type="button" class="aq-card" data-jump="audit"><span class="aq-ic">${icon('history')}</span><b>${t('admin.audit')}</b></button>
        <button type="button" class="aq-card" data-jump="sys"><span class="aq-ic">${icon('sliders')}</span><b>${t('admin.sys')}</b></button>
      </div>
    </div>

    <div class="card">
      <div class="card-head adm-chart-head">
        <h3>${t('dash.chart')}</h3>
        <div class="adm-runtime-pills">
          <span class="badge">${t('dash.uptime', { h: Math.floor(s.uptimeSec / 3600), v: esc(s.nodeVersion), m: s.memMB })}</span>
        </div>
      </div>
      <div class="legend" style="padding-top:12px"><span><i style="background:#4f6ef7"></i>${t('dash.sent')}</span><span><i style="background:#2fb487"></i>${t('dash.received')}</span></div>
      <div class="chart-box"><svg viewBox="0 0 ${W} ${H}" style="width:100%;display:block">${bars}</svg></div>
    </div>`;

  if (switchSection) {
    el.querySelectorAll('[data-jump]').forEach(node => {
      node.style.cursor = 'pointer';
      node.addEventListener('click', () => switchSection(node.dataset.jump));
    });
  }
}

// ---------- 用户管理 ----------
async function usersView(el) {
  const r = await API.get('/admin/users');
  el.innerHTML = `
    <div class="card"><div class="card-head">
      <h3>${t('users.count', { n: r.users.length })}</h3>
      <button class="btn btn-primary btn-sm" id="u-new">${icon('plus')} ${t('users.new')}</button>
    </div>
    <div class="table-wrap"><table class="table adm-table">
      <thead><tr><th>${t('users.usercol')}</th><th>${t('users.role')}</th><th>${t('users.status')}</th><th>${t('users.mailcol')}</th><th>${t('users.storagecol')}</th><th>2FA</th><th>${t('users.lastlogin')}</th><th></th></tr></thead>
      <tbody>${r.users.map(u => {
        const pct = Math.min(100, (u.used_bytes / Math.max(u.quota_bytes, 1)) * 100);
        return `<tr>
          <td class="m-primary"><div style="display:flex;gap:9px;align-items:center">${avatarHtml(u.display_name || u.address, 'avatar-sm')}
            <div style="min-width:0"><div style="font-weight:600">${esc(u.display_name || u.address.split('@')[0])}</div>
            <div style="font-size:11.5px;color:var(--text-3);word-break:break-all">${esc(u.address)}</div></div></div></td>
          <td data-label="${esc(t('users.role'))}"><span class="badge ${u.role === 'admin' ? 'badge-blue' : u.role === 'temp' ? 'badge-amber' : ''}">${u.role}</span></td>
          <td data-label="${esc(t('users.status'))}"><span class="badge ${u.status === 'active' ? 'badge-green' : 'badge-red'}">${u.status === 'active' ? t('users.active') : t('users.banned')}</span></td>
          <td data-label="${esc(t('users.mailcol'))}">${u.message_count}</td>
          <td data-label="${esc(t('users.storagecol'))}"><div style="min-width:110px;width:100%">${fmtBytes(u.used_bytes)} / ${fmtBytes(u.quota_bytes)}
            <div style="height:4px;background:var(--border);border-radius:3px;margin-top:4px"><div style="width:${pct}%;height:100%;border-radius:3px;background:${pct > 85 ? 'var(--danger)' : 'var(--primary)'}"></div></div></div></td>
          <td data-label="2FA">${u.totp_enabled ? '<span class="badge badge-green">ON</span>' : '<span class="badge">OFF</span>'}</td>
          <td data-label="${esc(t('users.lastlogin'))}" style="font-size:12px">${u.last_login_at ? fmtFull(u.last_login_at) : '-'}</td>
          <td class="m-actions" style="white-space:nowrap">
            <button class="btn btn-sm" data-edit='${esc(JSON.stringify({ id: u.id, display_name: u.display_name, role: u.role, quota: Math.round(u.quota_bytes / 1048576) }))}'>${t('users.edit')}</button>
            ${u.status === 'active'
              ? `<button class="btn btn-sm" data-ban="${u.id}">${t('users.ban')}</button>`
              : `<button class="btn btn-sm" data-unban="${u.id}">${t('users.unban')}</button>`}
            <button class="btn btn-sm btn-ghost" data-del="${u.id}">${icon('trash')}</button>
          </td>
        </tr>`;
      }).join('')}</tbody>
    </table></div></div>`;

  el.querySelector('#u-new').addEventListener('click', () => {
    const m = modal({
      title: t('users.new_title'),
      body: `
        <div class="field"><label>${t('users.addr')}</label><input class="input" id="nu-addr" placeholder="user@localhost"></div>
        <div class="field"><label>${t('users.display')}</label><input class="input" id="nu-name"></div>
        <div class="form-row">
          <div class="field"><label>${t('users.role')}</label><select class="input" id="nu-role">
            <option value="user">${t('users.role_user')}</option><option value="admin">${t('users.role_admin')}</option><option value="temp">${t('users.role_temp')}</option>
          </select></div>
          <div class="field"><label>${t('users.quota')}</label><input class="input" id="nu-quota" type="number" min="1" value="${r.defaultQuotaMB}"></div>
        </div>
        <div class="field"><label>${t('users.init_pwd')}</label><input class="input" id="nu-pass"></div>`,
      footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="nu-ok">${t('users.create')}</button>`,
    });
    m.el.querySelector('#nu-ok').addEventListener('click', async () => {
      try {
        const r = await API.post('/admin/users', {
          address: m.el.querySelector('#nu-addr').value.trim(),
          displayName: m.el.querySelector('#nu-name').value.trim(),
          role: m.el.querySelector('#nu-role').value,
          quotaMB: Number(m.el.querySelector('#nu-quota').value) || undefined,
          password: m.el.querySelector('#nu-pass').value || undefined,
        });
        m.close();
        if (r.initialPassword) {
          modal({ title: t('users.created'), body: `<p>${t('users.initial_pw')}:</p><div class="otp-secret">${esc(r.initialPassword)}</div><p style="font-size:12px;color:var(--text-3);margin-top:10px">${t('users.initial_pw_hint')}</p>` });
        } else toast(t('users.created'), 'ok');
        renderSection();
      } catch (e) { toast(e.message, 'err'); }
    });
  });

  el.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => {
    const u = JSON.parse(b.dataset.edit);
    const m = modal({
      title: t('users.edit_title'),
      body: `
        <div class="field"><label>${t('users.display')}</label><input class="input" id="eu-name" value="${esc(u.display_name)}"></div>
        <div class="form-row">
          <div class="field"><label>${t('users.role')}</label><select class="input" id="eu-role">
            <option value="user" ${u.role === 'user' ? 'selected' : ''}>${t('users.role_user')}</option>
            <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>${t('users.role_admin')}</option>
            <option value="temp" ${u.role === 'temp' ? 'selected' : ''}>${t('users.role_temp')}</option>
          </select></div>
          <div class="field"><label>${t('users.quota')}</label><input class="input" id="eu-quota" type="number" value="${u.quota}"></div>
        </div>
        <div class="field"><label>${t('users.reset_pwd')}</label><input class="input" id="eu-pass"></div>`,
      footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="eu-ok">${t('contacts.save')}</button>`,
    });
    m.el.querySelector('#eu-ok').addEventListener('click', async () => {
      try {
        const body = {
          displayName: m.el.querySelector('#eu-name').value,
          role: m.el.querySelector('#eu-role').value,
          quotaMB: parseInt(m.el.querySelector('#eu-quota').value),
        };
        const pw = m.el.querySelector('#eu-pass').value;
        if (pw) body.password = pw;
        await API.patch('/admin/users/' + u.id, body);
        m.close();
        toast(t('users.saved'), 'ok');
        renderSection();
      } catch (e) { toast(e.message, 'err'); }
    });
  }));
  el.querySelectorAll('[data-ban]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm(t('users.ban_confirm'))) return;
    await API.patch('/admin/users/' + b.dataset.ban, { status: 'banned' });
    toast(t('users.banned_ok'), 'ok');
    renderSection();
  }));
  el.querySelectorAll('[data-unban]').forEach(b => b.addEventListener('click', async () => {
    await API.patch('/admin/users/' + b.dataset.unban, { status: 'active' });
    toast(t('users.unbanned_ok'), 'ok');
    renderSection();
  }));
  el.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm(t('users.del_confirm'))) return;
    await API.del('/admin/users/' + b.dataset.del);
    toast(t('users.deleted_ok'), 'ok');
    renderSection();
  }));
}

// ---------- 域名管理 ----------
async function domainsView(el) {
  const r = await API.get('/admin/domains');
  el.innerHTML = `
    <div class="card"><div class="card-head">
      <h3>${t('dom.count', { n: r.domains.length })}</h3>
      <button class="btn btn-primary btn-sm" id="d-new">${icon('plus')} ${t('dom.add')}</button>
    </div>
    <div class="table-wrap"><table class="table adm-table">
      <thead><tr><th>${t('dom.name')}</th><th>${t('dom.dkim_sel')}</th><th>${t('dom.catchall')}</th><th>${t('dom.created_at')}</th><th></th></tr></thead>
      <tbody>${r.domains.map(d => `
        <tr>
          <td class="m-primary"><b>${esc(d.name)}</b>${d.is_primary ? ` <span class="badge badge-blue">${t('dom.primary')}</span>` : ''}</td>
          <td data-label="${esc(t('dom.dkim_sel'))}"><code>${esc(d.dkim_selector)}._domainkey</code></td>
          <td data-label="${esc(t('dom.catchall'))}">${d.catch_all_mailbox ? `<span class="badge badge-amber">${esc(d.catch_all_mailbox)}</span>` : `<span class="badge">${t('dom.unset')}</span>`}</td>
          <td data-label="${esc(t('dom.created_at'))}" style="font-size:12px">${fmtFull(d.created_at)}</td>
          <td class="m-actions" style="white-space:nowrap">
            <button class="btn btn-sm" data-dns="${d.id}">${t('dom.dns_btn')}</button>
            <button class="btn btn-sm" data-catch="${d.id}" data-cur="${esc(d.catch_all_mailbox || '')}">${t('dom.catchall')}</button>
            <button class="btn btn-sm btn-ghost" data-del="${d.id}">${icon('trash')}</button>
          </td>
        </tr>`).join('')}</tbody>
    </table></div></div>`;

  el.querySelector('#d-new').addEventListener('click', () => {
    const m = modal({
      title: t('dom.add_title'),
      body: `<div class="field"><label>${t('dom.name')}</label><input class="input" id="dn-name" placeholder="example.com"></div>
        <p style="font-size:12.5px;color:var(--text-2)">${t('dom.add_hint')}</p>`,
      footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="dn-ok">${t('dom.add_btn')}</button>`,
    });
    m.el.querySelector('#dn-ok').addEventListener('click', async () => {
      try {
        await API.post('/admin/domains', { name: m.el.querySelector('#dn-name').value.trim() });
        m.close();
        toast(t('dom.added'), 'ok');
        renderSection();
      } catch (e) { toast(e.message, 'err'); }
    });
  });

  el.querySelectorAll('[data-dns]').forEach(b => b.addEventListener('click', () => {
    const dnsModal = modal({
      title: t('dom.dns_title'),
      wide: true,
      body: `
        <div class="field" style="max-width:320px"><label>${t('dom.dns_ip')}</label>
          <input class="input" id="dns-ip" value="" placeholder="${t('dom.ip_ph')}"></div>
        <div id="dns-records"><div class="spinner"></div></div>`,
      footer: `<button class="btn btn-primary" id="dns-check">${icon('refresh')} ${t('dom.check_btn')}</button><button class="btn" data-close>${t('dom.close')}</button>`,
    });
    const loadDns = async () => {
      const box = dnsModal.el.querySelector('#dns-records');
      box.innerHTML = '<div class="spinner"></div>';
      try {
        const ip = dnsModal.el.querySelector('#dns-ip').value.trim() || '203.0.113.10';
        const r = await API.get(`/admin/domains/${b.dataset.dns}/dns?ip=${encodeURIComponent(ip)}`);
        dnsModal.el.querySelector('.modal-head h3').textContent = `${t('dom.dns_title')} — ${r.domain}`;
        box.innerHTML = `
          <p style="font-size:12.5px;color:var(--text-2);margin-bottom:12px">${t('dom.dns_lead')}</p>
          <div class="table-wrap"><table class="table dns-table adm-table">
            <thead><tr><th>${t('dom.type')}</th><th>${t('dom.host')}</th><th>${t('dom.value')}</th><th>${t('dom.note')}</th></tr></thead>
            <tbody>${r.records.map(rec => `
              <tr><td class="m-primary"><b>${esc(rec.type)}</b></td>
              <td data-label="${esc(t('dom.host'))}" style="max-width:190px;word-break:break-all">${esc(rec.name)}</td>
              <td data-label="${esc(t('dom.value'))}" style="max-width:330px"><code>${esc(rec.value.slice(0, 120))}${rec.value.length > 120 ? '…' : ''}</code>
                <button class="copy-btn" data-copy="${esc(rec.value)}" title="${t('dom.copy')}">${icon('copy')}</button></td>
              <td data-label="${esc(t('dom.note'))}" style="color:var(--text-2);font-size:12px">${esc(rec.note)}</td></tr>`).join('')}</tbody>
          </table></div>
          <p style="font-size:12px;color:var(--text-3);margin-top:12px">${t('dom.dns_tip')}</p>`;
        box.querySelectorAll('[data-copy]').forEach(c => c.addEventListener('click', () => {
          copyText(c.dataset.copy).then(() => toast(t('dom.copied'), 'ok')).catch(() => toast(t('ai.copy') + ' ✗', 'err'));
        }));
      } catch (e) { box.innerHTML = `<div class="empty-state">${icon('alert')}<div>${esc(e.message)}</div></div>`; }
    };
    const renderResults = (r) => {
      const box = dnsModal.el.querySelector('#dns-records');
      const fails = r.results.filter(x => !x.ok);
      box.innerHTML = `
        ${r.ok
          ? `<div class="junk-warn" style="background:rgba(47,158,110,.12);color:var(--success)">${icon('check')} ${t('dom.check_allok')}</div>`
          : `<div class="junk-warn" style="cursor:pointer" id="dns-fail-alert">${icon('alert')} <b>${t('dom.check_missing', { n: fails.length })}</b> — ${t('dom.check_click')}</div>`}
        <div class="table-wrap"><table class="table adm-table">
          <thead><tr><th>${t('dom.check_item')}</th><th>${t('dom.check_expect')}</th><th>${t('dom.check_found')}</th><th>${t('filters.status')}</th></tr></thead>
          <tbody>${r.results.map(x => `
            <tr>
              <td class="m-primary"><b>${esc(x.name)}</b>${x.note ? `<div style="font-size:11px;color:var(--text-3);margin-top:3px">${esc(x.note)}</div>` : ''}</td>
              <td data-label="${esc(t('dom.check_expect'))}" style="max-width:170px;word-break:break-all;font-size:12px">${esc(x.expected)}</td>
              <td data-label="${esc(t('dom.check_found'))}" style="max-width:230px;word-break:break-all;font-size:12px">${esc(x.found || '—')}</td>
              <td data-label="${esc(t('filters.status'))}"><span class="badge ${x.ok ? 'badge-green' : 'badge-red'}">${x.ok ? t('dom.check_okrec') : t('dom.check_missingrec')}</span></td>
            </tr>`).join('')}</tbody>
        </table></div>
        <p style="font-size:12px;color:var(--text-3);margin-top:10px">${t('dom.check_note')}</p>`;
      box.querySelector('#dns-fail-alert')?.addEventListener('click', () => showFailPopup(fails));
    };
    const showFailPopup = (fails) => {
      const m = modal({
        title: t('dom.check_missing', { n: fails.length }),
        body: `
          <p style="font-size:13px;color:var(--text-2);margin-bottom:12px">${t('dom.check_missing_hint')}</p>
          ${fails.map(f => `
            <div style="border:1px solid var(--danger);border-radius:9px;padding:11px 14px;margin-bottom:10px">
              <b style="color:var(--danger)">${esc(f.name)}</b>
              <div style="font-size:12px;margin-top:5px">${t('dom.check_expect')}: <code>${esc(f.expected)}</code></div>
              <div style="font-size:12px">${t('dom.check_found')}: <code>${esc(f.found || '— 未解析到 —')}</code></div>
              ${f.note ? `<div style="font-size:11.5px;color:var(--text-3);margin-top:4px">${esc(f.note)}</div>` : ''}
            </div>`).join('')}
          <p style="font-size:12px;color:var(--text-3)">${t('dom.check_missing_tip')}</p>`,
      footer: `<button class="btn btn-primary" data-close>${t('dom.close')}</button>`,
      });
    };
    const runCheck = async () => {
      const box = dnsModal.el.querySelector('#dns-records');
      box.innerHTML = `<div style="text-align:center;padding:16px"><span class="spinner"></span><div style="color:var(--text-3);font-size:12.5px">${t('dom.check_running')}</div></div>`;
      try {
        const ip = dnsModal.el.querySelector('#dns-ip').value.trim() || '';
        const r = await API.get(`/admin/domains/${b.dataset.dns}/check?ip=${encodeURIComponent(ip)}`);
        renderResults(r);
      } catch (e) { box.innerHTML = `<div class="empty-state">${icon('alert')}<div>${esc(e.message)}</div></div>`; }
    };
    dnsModal.el.querySelector('#dns-check').addEventListener('click', runCheck);
    dnsModal.el.querySelector('#dns-ip').addEventListener('change', loadDns);
    // 自动探测服务器公网出口 IP 预填（NAT/多线路环境探测值可能不准，可手动修改后回车刷新）
    API.get('/admin/myip').then(({ ip }) => {
      if (ip) dnsModal.el.querySelector('#dns-ip').value = ip;
      loadDns();
    }).catch(loadDns);
  }));

  el.querySelectorAll('[data-catch]').forEach(b => b.addEventListener('click', () => {
    const m = modal({
      title: t('dom.catchall'),
      body: `
        <p style="font-size:12.5px;color:var(--text-2);margin-bottom:12px">${t('dom.catchall_hint')}</p>
        <div class="field"><label>${t('dom.target')}</label>
          <input class="input" id="ca-target" placeholder="${t('alias.dest_ph')}" value="${esc(b.dataset.cur || '')}"></div>`,
      footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="ca-ok">${t('contacts.save')}</button>`,
    });
    m.el.querySelector('#ca-ok').addEventListener('click', async () => {
      try {
        await API.patch('/admin/domains/' + b.dataset.catch, { catchAll: m.el.querySelector('#ca-target').value.trim() || false });
        m.close();
        toast(t('users.saved'), 'ok');
        renderSection();
      } catch (e) { toast(e.message, 'err'); }
    });
  }));

  el.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm(t('dom.del_confirm'))) return;
    try {
      await API.del('/admin/domains/' + b.dataset.del);
      toast(t('contacts.deleted'), 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  }));
}

// ---------- 别名 ----------
async function aliasesView(el) {
  const r = await API.get('/admin/aliases');
  el.innerHTML = `
    <div class="card"><div class="card-head">
      <h3>${t('alias.count', { n: r.aliases.length })}</h3>
      <button class="btn btn-primary btn-sm" id="al-new">${icon('plus')} ${t('alias.new')}</button>
    </div>
    <div class="table-wrap"><table class="table adm-table">
      <thead><tr><th>${t('alias.src')}</th><th>${t('alias.dest')}</th><th>${t('filters.status')}</th><th></th></tr></thead>
      <tbody>${r.aliases.length ? r.aliases.map(a => `
        <tr>
          <td class="m-primary"><b>${esc(a.source)}</b></td>
          <td data-label="${esc(t('alias.dest'))}">${icon('forward')} ${esc(a.destination)}</td>
          <td data-label="${esc(t('filters.status'))}"><span class="badge ${a.enabled ? 'badge-green' : ''}">${a.enabled ? t('filters.on') : t('filters.off')}</span></td>
          <td class="m-actions" style="white-space:nowrap">
            <button class="btn btn-sm" data-toggle="${a.id}" data-en="${a.enabled}">${a.enabled ? t('filters.disable') : t('filters.enable')}</button>
            <button class="btn btn-sm btn-ghost" data-del="${a.id}">${icon('trash')}</button>
          </td>
        </tr>`).join('') : `<tr class="m-empty"><td colspan="4"><div class="empty-state">${t('alias.none')}</div></td></tr>`}</tbody>
    </table></div>
    <div class="card-body" style="border-top:1px solid var(--border);font-size:12px;color:var(--text-3)">${t('alias.hint')}</div></div>`;

  el.querySelector('#al-new').addEventListener('click', () => {
    const m = modal({
      title: t('alias.new_title'),
      body: `
        <div class="field"><label>${t('alias.src')}</label><input class="input" id="an-src" placeholder="info@example.com"></div>
        <div class="field"><label>${t('alias.dest')}</label><input class="input" id="an-dst" placeholder="${t('alias.dest_ph')}"></div>`,
      footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="an-ok">${t('alias.create')}</button>`,
    });
    m.el.querySelector('#an-ok').addEventListener('click', async () => {
      try {
        await API.post('/admin/aliases', { source: m.el.querySelector('#an-src').value.trim(), destination: m.el.querySelector('#an-dst').value.trim() });
        m.close();
        toast(t('alias.create') + ' ✓', 'ok');
        renderSection();
      } catch (e) { toast(e.message, 'err'); }
    });
  });
  el.querySelectorAll('[data-toggle]').forEach(b => b.addEventListener('click', async () => {
    await API.patch('/admin/aliases/' + b.dataset.toggle, { enabled: b.dataset.en !== '1' });
    renderSection();
  }));
  el.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    await API.del('/admin/aliases/' + b.dataset.del);
    toast(t('contacts.deleted'), 'ok');
    renderSection();
  }));
}

// ---------- 外发队列 ----------
async function queueView(el) {
  const r = await API.get('/admin/queue');
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${t('queue.title')}</h3></div>
    <div class="table-wrap"><table class="table adm-table">
      <thead><tr><th>${t('queue.sender')}</th><th>${t('queue.rcpt')}</th><th>${t('queue.status')}</th><th>${t('queue.attempts')}</th><th>${t('queue.error')}</th><th>${t('queue.next')}</th></tr></thead>
      <tbody>${r.queue.length ? r.queue.map(qi => `
        <tr>
          <td class="m-primary"><b>${esc(qi.sender)}</b><div class="m-sub">→ ${esc(qi.recipient)}</div></td>
          <td class="m-desk-only">${esc(qi.recipient)}</td>
          <td data-label="${esc(t('queue.status'))}"><span class="badge ${qi.status === 'sent' ? 'badge-green' : qi.status === 'failed' ? 'badge-red' : 'badge-amber'}">${qi.status}</span></td>
          <td data-label="${esc(t('queue.attempts'))}">${qi.attempts}</td>
          <td data-label="${esc(t('queue.error'))}" class="m-wrap-text" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--text-3)" title="${esc(qi.last_error)}">${esc(qi.last_error || '-')}</td>
          <td data-label="${esc(t('queue.next'))}" style="font-size:12px">${qi.status === 'queued' ? fmtFull(qi.next_attempt_at) : '-'}</td>
        </tr>`).join('') : `<tr class="m-empty"><td colspan="6"><div class="empty-state">${t('queue.none')}</div></td></tr>`}</tbody>
    </table></div></div>
    <p style="font-size:12px;color:var(--text-3);margin-top:10px">${t('queue.hint')}</p>`;
}

// ---------- 全局黑名单 ----------
async function blView(el) {
  const r = await API.get('/admin/blacklist');
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${t('blacklist.card')}</h3></div><div class="card-body">
      <div class="adm-inline-form" style="display:flex;gap:9px;margin-bottom:14px">
        <input class="input" id="gb-input" placeholder="${t('blacklist.ph')}">
        <button class="btn btn-primary" id="gb-add">${t('blacklist.add')}</button>
      </div>
      <div class="table-wrap"><table class="table adm-table">
        <thead><tr><th>${t('blacklist.pattern')}</th><th>${t('blacklist.added_at')}</th><th></th></tr></thead>
        <tbody>${r.entries.length ? r.entries.map(e => `
          <tr><td class="m-primary"><code>${esc(e.pattern)}</code></td><td data-label="${esc(t('blacklist.added_at'))}" style="font-size:12px">${fmtFull(e.created_at)}</td>
          <td class="m-actions"><button class="btn btn-sm btn-ghost" data-del="${e.id}">${icon('trash')}</button></td></tr>`).join('')
        : `<tr class="m-empty"><td colspan="3" style="color:var(--text-3)">${t('blacklist.empty')}</td></tr>`}</tbody>
      </table></div>
    </div></div>`;
  el.querySelector('#gb-add').addEventListener('click', async () => {
    try {
      await API.post('/admin/blacklist', { pattern: el.querySelector('#gb-input').value.trim() });
      el.querySelector('#gb-input').value = '';
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  });
  el.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    await API.del('/admin/blacklist/' + b.dataset.del);
    renderSection();
  }));
}

// ---------- 审计日志 ----------
async function auditView(el, page = 1) {
  const r = await API.get(`/admin/audit?page=${page}`);
  const pages = Math.max(1, Math.ceil(r.total / r.pageSize));
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${t('audit.count', { n: r.total })}</h3></div>
    <div class="table-wrap"><table class="table adm-table">
      <thead><tr><th>${t('audit.time')}</th><th>${t('audit.actor')}</th><th>${t('audit.action')}</th><th>${t('audit.detail')}</th><th>IP</th></tr></thead>
      <tbody>${r.logs.map(l => `
        <tr>
          <td data-label="${esc(t('audit.time'))}" style="font-size:12px;white-space:nowrap">${fmtFull(l.created_at)}</td>
          <td data-label="${esc(t('audit.actor'))}" style="font-size:12.5px">${esc(l.actor || '-')}</td>
          <td class="m-primary"><span class="badge">${esc(l.action)}</span></td>
          <td data-label="${esc(t('audit.detail'))}" class="m-wrap-text" style="font-size:12px;color:var(--text-2);max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(l.detail)}">${esc(l.detail)}</td>
          <td data-label="IP" style="font-size:12px">${esc(l.ip || '-')}</td>
        </tr>`).join('')}</tbody>
    </table></div>
    <div class="list-foot"><span>${t('audit.page', { p: r.page, t: pages })}</span><span style="display:flex;gap:6px">
      <button class="btn btn-sm btn-ghost" id="au-prev" ${r.page <= 1 ? 'disabled' : ''}>${t('audit.prev')}</button>
      <button class="btn btn-sm btn-ghost" id="au-next" ${r.page >= pages ? 'disabled' : ''}>${t('audit.next')}</button>
    </span></div></div>`;
  el.querySelector('#au-prev')?.addEventListener('click', () => auditView(el, r.page - 1));
  el.querySelector('#au-next')?.addEventListener('click', () => auditView(el, r.page + 1));
}

async function updateView(el) {
  el.innerHTML = `<div class="card">
    <div class="card-head"><h3>${t('update.title')}</h3><button class="btn btn-sm" id="update-check">${icon('refresh')} ${t('update.check')}</button></div>
    <div class="card-body"><p id="update-status" role="status"></p><div class="field-hint" id="update-detail"></div>
      <button id="update-apply" class="btn btn-primary" style="margin-top:16px" disabled>${t('update.apply')}</button>
      <p class="field-hint">${t('update.hint')}</p>
      <a href="https://github.com/chenyuwebwawa/OpenMail/blob/main/CHANGELOG.md" target="_blank" rel="noopener noreferrer">${t('update.notes')}</a>
    </div></div>`;
  const check = el.querySelector('#update-check');
  const apply = el.querySelector('#update-apply');
  const status = el.querySelector('#update-status');
  const detail = el.querySelector('#update-detail');
  let info;
  async function refresh(force = false) {
    check.disabled = apply.disabled = true;
    status.textContent = t('update.checking');
    try {
      info = await API.get('/admin/update' + (force ? '?refresh=1' : ''));
      status.textContent = info.error || t(info.applying ? 'update.running' : info.dirty ? 'update.dirty' : info.available ? 'update.available' : 'update.current');
      const dirtyHint = info.dirtyFiles?.length ? ` · ${info.dirtyFiles.slice(0, 5).join(', ')}${info.dirtyFiles.length > 5 ? ` (+${info.dirtyFiles.length - 5})` : ''}` : '';
      detail.textContent = [info.current?.slice(0, 12), info.latest && '→ ' + info.latest.slice(0, 12), info.checkedAt && fmtFull(info.checkedAt)].filter(Boolean).join('  ') + dirtyHint;
      apply.disabled = !!(info.applying || !info.available || info.dirty || info.error);
      if (info.applying || (info.docker && force)) setTimeout(() => { if (status.isConnected) refresh(); }, 4500);
    } catch (e) { status.textContent = e.message; }
    finally { check.disabled = false; }
  }
  check.onclick = () => refresh(true);
  apply.onclick = async () => {
    const revision = info.latest;
    apply.disabled = check.disabled = true;
    status.textContent = t('update.running');
    try { await API.post('/admin/update', { revision }); }
    catch (e) { status.textContent = e.message; check.disabled = false; return; }
    for (let i = 0; i < 240 && status.isConnected; i++) {
      await new Promise(resolve => setTimeout(resolve, 4000));
      try {
        const result = await API.get('/admin/update');
        if (!result.applying && result.current === revision) { location.reload(); return; }
        if (result.error) { status.textContent = result.error; check.disabled = false; return; }
      } catch { /* 服务重启期间继续轮询 */ }
    }
    check.disabled = false;
    status.textContent = t('update.timeout');
  };
  await refresh();
}

async function storageView(el) {
  const cfg = await API.get('/admin/storage');
  const st = cfg.stats || {};
  const PRESET_DAYS = [0, 7, 30, 90, 180, 365];
  const curDays = Number(cfg.retentionDays || 0);
  const isCustomDays = curDays > 0 && !PRESET_DAYS.includes(curDays);

  const field = (key, label, initial = '', type = 'text') => `<div class="field">
    <label for="storage-${key}">${t('storage.' + label)}</label>
    <input class="input" id="storage-${key}" name="${key}" type="${type}" value="${esc(initial)}" autocomplete="${type === 'password' ? 'new-password' : 'off'}">
  </div>`;

  el.innerHTML = `<div class="card">
    <div class="card-head"><h3>${t('storage.title')}</h3><span class="badge badge-blue">${cfg.type === 'local' ? t('storage.local') : cfg.type.toUpperCase()}</span></div>
    <form class="card-body" id="storage-form">
      <div class="field"><label for="storage-type">${t('storage.backend')}</label>
        <select class="input" name="type" id="storage-type">
          ${Object.entries({ local: t('storage.local'), oss: t('storage.oss'), s3: t('storage.s3'), ftps: 'FTPS (Explicit TLS)', ftp: 'FTP' }).map(([k,v]) => `<option value="${k}" ${k === cfg.type ? 'selected' : ''}>${v}</option>`).join('')}
        </select>
      </div>
      <div id="storage-remote">
        <div class="form-row">${field('endpoint', 'endpoint', cfg.endpoint)}${field('port', 'port', cfg.port || 21, 'number')}</div>
        <div class="form-row">${field('bucket', 'bucket', cfg.bucket)}${field('region', 'region', cfg.region)}</div>
        <div class="form-row">${field('user', 'user', cfg.user)}${field('secret', 'secret', '', 'password')}</div>
        ${field('prefix', 'prefix', cfg.prefix ?? 'openmail')}
        <p class="field-hint" id="storage-warning"></p>
      </div>
      <p class="field-hint">${t('storage.hint')}</p>
      <div class="ai-actions" style="margin-top:16px">
        <button class="btn" type="button" id="storage-test">${t('storage.test')}</button>
        <button class="btn btn-primary" type="submit">${t('sys.save')}</button>
        <span role="status"></span>
      </div>
    </form>
  </div>

  <div class="card" style="margin-top:16px">
    <div class="card-head">
      <h3>${icon('clock')} ${t('storage.retention_title')}</h3>
      <span class="badge ${curDays === 0 ? 'badge-green' : 'badge-amber'}" id="ret-badge">${curDays === 0 ? t('storage.att_forever') : t('storage.retention_days_opt', { d: curDays })}</span>
    </div>
    <div class="card-body">
      <p class="field-hint" style="margin:0 0 12px">${t('storage.retention_desc')}</p>
      <div class="form-row">
        <div class="field" style="flex:1">
          <label for="ret-preset">${t('storage.retention_policy')}</label>
          <select class="input" id="ret-preset">
            <option value="0" ${curDays === 0 ? 'selected' : ''}>${t('storage.retention_forever')}</option>
            ${[7, 30, 90, 180, 365].map(d => `<option value="${d}" ${curDays === d ? 'selected' : ''}>${t('storage.retention_days_opt', { d })}</option>`).join('')}
            <option value="custom" ${isCustomDays ? 'selected' : ''}>${t('storage.retention_custom')}</option>
          </select>
        </div>
        <div class="field ret-custom-wrap" id="ret-custom-wrap" style="${isCustomDays ? '' : 'display:none'}">
          <label for="ret-custom">${t('storage.retention_custom_label')}</label>
          <input class="input" id="ret-custom" type="number" min="1" max="36500" step="1" value="${isCustomDays ? curDays : 30}">
        </div>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
        <button class="btn btn-primary" type="button" id="ret-save">${t('sys.save')}</button>
        <button class="btn btn-danger" type="button" id="ret-purge">${icon('trash')} ${t('storage.purge_now')}${st.expiredCount ? ` (${st.expiredCount})` : ''}</button>
        <span id="ret-status" style="font-size:12.5px;color:var(--text-3)"></span>
      </div>
    </div>
  </div>

  <div class="card" style="margin-top:16px">
    <div class="card-head">
      <h3>${icon('paperclip')} ${t('storage.att_title')}</h3>
      <div style="display:flex;gap:8px;align-items:center">
        <button class="btn btn-sm btn-danger" type="button" id="att-batch-del" disabled>${icon('trash')} ${t('storage.att_batch_del')}</button>
        <button class="btn btn-sm" type="button" id="att-refresh">${icon('refresh')}</button>
      </div>
    </div>
    <div class="card-body">
      <div class="stat-grid" id="att-stats" style="margin-bottom:14px">
        <div class="stat-card"><div class="label">${t('storage.att_total')}</div><div class="value" id="as-total">${st.totalCount || 0}</div><div class="hint" id="as-expired">${st.expiredCount ? `${t('storage.att_expired')}: ${st.expiredCount}` : ''}</div></div>
        <div class="stat-card"><div class="label">${t('storage.att_size')}</div><div class="value" id="as-bytes">${fmtBytes(st.totalBytes || 0)}</div></div>
        <div class="stat-card"><div class="label">${t('storage.att_local')}</div><div class="value" id="as-local">${st.localCount || 0}</div><div class="hint" id="as-local-b">${fmtBytes(st.localBytes || 0)}</div></div>
        <div class="stat-card"><div class="label">${t('storage.att_remote')}</div><div class="value" id="as-remote">${st.remoteCount || 0}</div><div class="hint" id="as-remote-b">${fmtBytes(st.remoteBytes || 0)}</div></div>
      </div>
      <div class="adm-att-filters" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;align-items:center">
        <input class="input" id="att-q" style="flex:1;min-width:180px" placeholder="${esc(t('storage.att_search'))}">
        <select class="input adm-att-loc" id="att-loc">
          <option value="all">${t('storage.att_loc_all')}</option>
          <option value="local">${t('storage.att_loc_local')}</option>
          <option value="remote">${t('storage.att_loc_remote')}</option>
        </select>
        <label class="scope-chip" style="margin:0"><input type="checkbox" id="att-exp"> ${t('storage.att_only_expired')}</label>
      </div>
      <div id="att-table-box"><div class="spinner"></div></div>
    </div>
  </div>`;

  const form = el.querySelector('#storage-form');
  const inputs = form.elements;
  const status = form.querySelector('[role="status"]');
  function display() {
    const type = inputs.type.value;
    const ftp = type.startsWith('ftp');
    form.querySelector('#storage-remote').hidden = type === 'local';
    inputs.port.parentElement.hidden = !ftp;
    inputs.region.parentElement.hidden = type !== 's3';
    inputs.bucket.parentElement.hidden = ftp;
    inputs.endpoint.placeholder = ftp ? 'ftp.example.com' : type === 'oss' ? 'https://oss-cn-hangzhou.aliyuncs.com' : 'https://s3.example.com';
    inputs.secret.placeholder = cfg.hasSecret && type === cfg.type ? t('storage.keep') : '';
    form.querySelector('#storage-warning').textContent = type === 'ftp' ? t('storage.plain') : '';
    status.textContent = '';
  }
  inputs.type.onchange = display;
  display();
  async function save(test) {
    const body = Object.fromEntries(new FormData(form));
    const buttons = form.querySelectorAll('button');
    buttons.forEach(b => b.disabled = true);
    status.textContent = t('update.checking');
    try {
      if (test) {
        await API.post('/admin/storage/test', body);
        status.textContent = t('storage.ok');
      } else {
        await API.put('/admin/storage', body);
        toast(t('sys.saved'), 'ok');
        if (form.isConnected) renderSection();
      }
    } catch (e) { status.textContent = e.message; }
    finally { buttons.forEach(b => b.disabled = false); }
  }
  form.onsubmit = e => { e.preventDefault(); save(false); };
  form.querySelector('#storage-test').onclick = () => save(true);

  // ---- 附件过期策略 ----
  const retPreset = el.querySelector('#ret-preset');
  const retCustomWrap = el.querySelector('#ret-custom-wrap');
  const retCustom = el.querySelector('#ret-custom');
  const retBadge = el.querySelector('#ret-badge');
  const retPurge = el.querySelector('#ret-purge');
  retPreset.addEventListener('change', () => {
    retCustomWrap.style.display = retPreset.value === 'custom' ? '' : 'none';
  });

  function updateStats(s) {
    if (!s) return;
    el.querySelector('#as-total').textContent = s.totalCount || 0;
    el.querySelector('#as-bytes').textContent = fmtBytes(s.totalBytes || 0);
    el.querySelector('#as-local').textContent = s.localCount || 0;
    el.querySelector('#as-local-b').textContent = fmtBytes(s.localBytes || 0);
    el.querySelector('#as-remote').textContent = s.remoteCount || 0;
    el.querySelector('#as-remote-b').textContent = fmtBytes(s.remoteBytes || 0);
    el.querySelector('#as-expired').textContent = s.expiredCount ? `${t('storage.att_expired')}: ${s.expiredCount}` : '';
    retPurge.innerHTML = `${icon('trash')} ${t('storage.purge_now')}${s.expiredCount ? ` (${s.expiredCount})` : ''}`;
    const d = Number(s.retentionDays || 0);
    retBadge.className = `badge ${d === 0 ? 'badge-green' : 'badge-amber'}`;
    retBadge.textContent = d === 0 ? t('storage.att_forever') : t('storage.retention_days_opt', { d });
  }

  el.querySelector('#ret-save').addEventListener('click', async () => {
    const days = retPreset.value === 'custom' ? parseInt(retCustom.value, 10) : parseInt(retPreset.value, 10);
    try {
      const r = await API.put('/admin/storage/retention', { retentionDays: days });
      updateStats(r.stats);
      toast(t('storage.retention_saved'), 'ok');
      loadAttachments();
    } catch (e) { toast(e.message, 'err'); }
  });

  retPurge.addEventListener('click', async () => {
    if (!confirm(t('storage.purge_confirm'))) return;
    retPurge.disabled = true;
    try {
      const r = await API.post('/admin/storage/purge-expired');
      updateStats(r.stats);
      toast(r.purged ? t('storage.purge_done', { n: r.purged, size: fmtBytes(r.freedBytes) }) : t('storage.purge_none'), 'ok');
      loadAttachments();
    } catch (e) { toast(e.message, 'err'); }
    finally { retPurge.disabled = false; }
  });

  // ---- 服务器全局附件列表 / 预览 / 删除 ----
  const attState = { page: 1, selected: new Set(), items: [] };
  const attQ = el.querySelector('#att-q');
  const attLoc = el.querySelector('#att-loc');
  const attExp = el.querySelector('#att-exp');
  const batchBtn = el.querySelector('#att-batch-del');
  const tableBox = el.querySelector('#att-table-box');

  function syncBatchBtn() {
    batchBtn.disabled = attState.selected.size === 0;
    batchBtn.innerHTML = `${icon('trash')} ${t('storage.att_batch_del')}${attState.selected.size ? ` (${attState.selected.size})` : ''}`;
  }

  function expiryBadge(a) {
    if (!a.expires_at) return `<span class="badge badge-green">${t('storage.att_forever')}</span>`;
    if (a.is_expired) return `<span class="badge badge-red">${t('storage.att_expired')}</span>`;
    const leftDays = Math.ceil((a.expires_at - Date.now()) / 86400_000);
    return `<span class="badge badge-amber" title="${esc(fmtFull(a.expires_at))}">${leftDays <= 1 ? t('storage.att_left_soon') : t('storage.att_left_days', { d: leftDays })}</span>`;
  }

  async function previewAttachment(a) {
    const ct = String(a.content_type || '').toLowerCase();
    const isRaster = /^image\/(png|gif|jpe?g|webp|avif)$/i.test(ct);
    const isPdf = ct === 'application/pdf';
    const isTextLike = /^(text\/|application\/(json|xml|javascript)|message\/rfc822)/i.test(ct)
      || /\.(txt|log|csv|json|xml|md|eml|ics|vcf|yml|yaml|conf|ini)$/i.test(a.filename);
    const previewUrl = `/api/admin/attachments/${a.id}/preview`;
    const dlUrl = `/api/admin/attachments/${a.id}/download`;

    let bodyHtml = `<div class="att-preview-box">${t('storage.att_preview_unsupported')}</div>`;
    if (isRaster) {
      bodyHtml = `<div class="att-preview-box"><img src="${previewUrl}" alt="${esc(a.filename)}"></div>`;
    } else if (isPdf) {
      bodyHtml = `<div class="att-preview-box"><iframe src="${previewUrl}" title="${esc(a.filename)}"></iframe></div>`;
    } else if (isTextLike) {
      bodyHtml = `<div class="att-preview-box"><pre id="att-pv-text">${t('update.checking')}</pre></div>`;
    }

    const dlg = modal({
      title: `${t('storage.att_preview_title')} — ${a.filename}`,
      wide: true,
      body: `
        <div style="font-size:12.5px;color:var(--text-2);margin-bottom:12px;display:flex;gap:14px;flex-wrap:wrap">
          <span><b>${t('storage.att_owner')}:</b> ${esc(a.user_address || '-')}</span>
          <span><b>${t('storage.att_size_col')}:</b> ${fmtBytes(a.size)}</span>
          <span><b>MIME:</b> ${esc(a.content_type)}</span>
          <span><b>${t('storage.att_created')}:</b> ${fmtFull(a.created_at)}</span>
        </div>
        ${bodyHtml}`,
      footer: `
        <a class="btn" href="${dlUrl}">${icon('download')} ${t('storage.att_download')}</a>
        <button class="btn btn-primary" data-close>${t('dom.close')}</button>`,
    });

    if (isTextLike) {
      try {
        const res = await fetch(previewUrl, { headers: API.token ? { Authorization: `Bearer ${API.token}` } : {} });
        const txt = await res.text();
        const pre = dlg.el.querySelector('#att-pv-text');
        if (pre) pre.textContent = txt.length > 200_000 ? txt.slice(0, 200_000) + '\n…' : txt;
      } catch (e) {
        const pre = dlg.el.querySelector('#att-pv-text');
        if (pre) pre.textContent = e.message;
      }
    }
  }

  async function loadAttachments() {
    if (!tableBox.isConnected) return;
    const qs = new URLSearchParams({
      page: String(attState.page),
      pageSize: '25',
      q: attQ.value.trim(),
      location: attLoc.value,
      expired: attExp.checked ? '1' : '0',
    });
    try {
      const r = await API.get('/admin/attachments?' + qs);
      if (!tableBox.isConnected) return;
      attState.items = r.attachments || [];
      attState.selected = new Set([...attState.selected].filter(id => attState.items.some(a => a.id === id)));
      updateStats(r.stats);
      syncBatchBtn();
      const pages = Math.max(1, Math.ceil((r.total || 0) / (r.pageSize || 25)));
      tableBox.innerHTML = attState.items.length ? `
        <div class="table-wrap"><table class="table adm-table">
          <thead><tr>
            <th style="width:28px"><input type="checkbox" id="att-sel-all"></th>
            <th>${t('storage.att_filename')}</th>
            <th>${t('storage.att_owner')}</th>
            <th>${t('storage.att_subject')}</th>
            <th>${t('storage.att_size_col')}</th>
            <th>${t('storage.att_storage_col')}</th>
            <th>${t('storage.att_created')}</th>
            <th>${t('storage.att_expiry')}</th>
            <th></th>
          </tr></thead>
          <tbody>${attState.items.map(a => `
            <tr>
              <td class="m-check-cell"><input type="checkbox" data-att-chk="${a.id}" ${attState.selected.has(a.id) ? 'checked' : ''}></td>
              <td class="m-primary" style="max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(a.filename)} (${esc(a.content_type)})">
                <b>${esc(a.filename)}</b>${a.is_inline ? ' <span class="badge">inline</span>' : ''}
              </td>
              <td data-label="${esc(t('storage.att_owner'))}" style="font-size:12.5px">${esc(a.user_address || '-')}</td>
              <td data-label="${esc(t('storage.att_subject'))}" class="m-wrap-text" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;color:var(--text-2)" title="${esc(a.subject)}">${esc(a.subject || '-')}</td>
              <td data-label="${esc(t('storage.att_size_col'))}" style="white-space:nowrap">${fmtBytes(a.size)}</td>
              <td data-label="${esc(t('storage.att_storage_col'))}"><span class="badge ${a.storage === 'local' ? '' : 'badge-blue'}">${a.storage === 'local' ? t('storage.local') : esc(a.storage.toUpperCase())}</span></td>
              <td data-label="${esc(t('storage.att_created'))}" style="font-size:12px;white-space:nowrap">${fmtFull(a.created_at)}</td>
              <td data-label="${esc(t('storage.att_expiry'))}" style="white-space:nowrap">${expiryBadge(a)}</td>
              <td class="m-actions" style="white-space:nowrap">
                <button class="btn btn-sm btn-ghost" type="button" data-att-view="${a.id}" title="${t('storage.att_view')}">${icon('eye')}</button>
                <a class="btn btn-sm btn-ghost" href="/api/admin/attachments/${a.id}/download" title="${t('storage.att_download')}">${icon('download')}</a>
                <button class="btn btn-sm btn-ghost" type="button" data-att-del="${a.id}" title="${t('mail.delete')}">${icon('trash')}</button>
              </td>
            </tr>`).join('')}</tbody>
        </table></div>
        <div class="list-foot" style="padding:10px 0 0">
          <span>${t('audit.page', { p: r.page, t: pages })} · ${r.total}</span>
          <span style="display:flex;gap:6px">
            <button class="btn btn-sm btn-ghost" type="button" id="att-prev" ${r.page <= 1 ? 'disabled' : ''}>${t('audit.prev')}</button>
            <button class="btn btn-sm btn-ghost" type="button" id="att-next" ${r.page >= pages ? 'disabled' : ''}>${t('audit.next')}</button>
          </span>
        </div>` : `<div class="empty-state">${icon('paperclip')}<div>${t('storage.att_none')}</div></div>`;

      const selAll = tableBox.querySelector('#att-sel-all');
      if (selAll) {
        selAll.checked = attState.items.length > 0 && attState.items.every(a => attState.selected.has(a.id));
        selAll.addEventListener('change', () => {
          if (selAll.checked) attState.items.forEach(a => attState.selected.add(a.id));
          else attState.selected.clear();
          tableBox.querySelectorAll('[data-att-chk]').forEach(c => { c.checked = selAll.checked; });
          syncBatchBtn();
        });
      }
      tableBox.querySelectorAll('[data-att-chk]').forEach(chk => chk.addEventListener('change', () => {
        const id = Number(chk.dataset.attChk);
        chk.checked ? attState.selected.add(id) : attState.selected.delete(id);
        syncBatchBtn();
      }));
      tableBox.querySelectorAll('[data-att-view]').forEach(btn => btn.addEventListener('click', () => {
        const a = attState.items.find(x => x.id === Number(btn.dataset.attView));
        if (a) previewAttachment(a);
      }));
      tableBox.querySelectorAll('[data-att-del]').forEach(btn => btn.addEventListener('click', async () => {
        const a = attState.items.find(x => x.id === Number(btn.dataset.attDel));
        if (!a || !confirm(t('storage.att_del_confirm', { name: a.filename }))) return;
        try {
          const res = await API.del('/admin/attachments/' + a.id);
          toast(t('storage.att_deleted', { n: res.deleted, size: fmtBytes(res.freedBytes) }), 'ok');
          loadAttachments();
        } catch (e) { toast(e.message, 'err'); }
      }));
      tableBox.querySelector('#att-prev')?.addEventListener('click', () => { attState.page--; loadAttachments(); });
      tableBox.querySelector('#att-next')?.addEventListener('click', () => { attState.page++; loadAttachments(); });
    } catch (e) { tableBox.innerHTML = `<div class="empty-state">${esc(e.message)}</div>`; }
  }

  let attDeb;
  attQ.addEventListener('input', () => { clearTimeout(attDeb); attDeb = setTimeout(() => { attState.page = 1; loadAttachments(); }, 300); });
  attLoc.addEventListener('change', () => { attState.page = 1; loadAttachments(); });
  attExp.addEventListener('change', () => { attState.page = 1; loadAttachments(); });
  el.querySelector('#att-refresh').addEventListener('click', () => loadAttachments());
  batchBtn.addEventListener('click', async () => {
    const ids = [...attState.selected];
    if (!ids.length || !confirm(t('storage.att_batch_confirm', { n: ids.length }))) return;
    batchBtn.disabled = true;
    try {
      const res = await API.post('/admin/attachments/batch-delete', { ids });
      attState.selected.clear();
      toast(t('storage.att_deleted', { n: res.deleted, size: fmtBytes(res.freedBytes) }), 'ok');
      loadAttachments();
    } catch (e) { toast(e.message, 'err'); }
    finally { syncBatchBtn(); }
  });
  await loadAttachments();
}

// ---------- 系统设置 ----------
async function sysView(el) {
  const r = await API.get('/admin/settings');
  el.innerHTML = `
    <div class="card"><div class="card-head"><h3>${t('sys.general')}</h3></div><div class="card-body">
      <div class="field"><label>${t('sys.site_name')}</label><input class="input" id="ss-name" value="${esc(r.siteName)}"></div>
      <div class="field">
        <label for="ss-message">${t('sys.message_limit')}</label>
        <input class="input" id="ss-message" type="number" min="1" max="51200" step="1" placeholder="${r.smtpDefaultMB}" value="${r.smtpOverride ? r.maxMessageMB : ''}">
        <p class="field-hint" id="ss-message-hint"></p>
        <p class="field-hint">${t('sys.large_hint')}</p>
      </div>
      <div class="field"><label for="ss-attach">${t('sys.attach_limit')}</label><input class="input" id="ss-attach" type="number" min="1" max="51200" required value="${r.maxAttachmentMB || 25}"></div>
      <div class="field"><label for="ss-quota">${t('sys.default_quota')}</label><input class="input" id="ss-quota" type="number" min="1" required value="${r.defaultQuotaMB}"></div>
      <div class="kv-row">
        <div><div class="k">${t('sys.openreg')}</div><div class="d">${t('sys.openreg_d')}</div></div>
        <label class="switch"><input type="checkbox" id="ss-reg" ${r.registration ? 'checked' : ''}><span class="slider"></span></label>
      </div>
      <div class="kv-row">
        <div><div class="k">${t('sys.regcode')}</div><div class="d">${t('sys.regcode_d')}</div></div>
        <input class="input adm-regcode-input" id="ss-code" value="${esc(r.adminCode)}">
      </div>
      <div style="margin-top:16px"><button class="btn btn-primary" id="ss-save">${t('sys.save')}</button></div>
    </div></div>

    <div class="card" style="margin-top:16px"><div class="card-head"><h3>${t('sys.services')}</h3></div><div class="card-body">
      <div class="kv-row"><div class="k">SMTP MX</div><span class="badge badge-blue">${t('sys.port_prod', { dev: r.smtp.mxPort, prod: 25 })}</span></div>
      <div class="kv-row"><div class="k">SMTP Submission</div><span class="badge badge-blue">${t('sys.port_prod', { dev: r.smtp.submissionPort, prod: 587 })}</span></div>
      <div class="kv-row"><div class="k">IMAP</div><span class="badge badge-blue">${t('sys.port_prod', { dev: r.smtp.imapPort, prod: 143 })}</span></div>
      <div class="kv-row"><div class="k">POP3</div><span class="badge badge-blue">${t('sys.port_prod', { dev: r.smtp.pop3Port, prod: 110 })}</span></div>
      <div class="kv-row"><div class="k">${t('sys.relay')}</div><span class="badge ${r.relay.configured ? 'badge-green' : 'badge-amber'}">${r.relay.configured ? t('sys.relay_on', { host: esc(r.relay.host), port: r.relay.port }) : t('sys.relay_off')}</span></div>
    </div></div>

    <div class="card" style="margin-top:16px"><div class="card-head"><h3>${t('sys.test')}</h3></div><div class="card-body">
      <div class="adm-inline-form" style="display:flex;gap:9px">
        <input class="input" id="ss-test-to" placeholder="${t('sys.test_ph')}">
        <button class="btn btn-primary" id="ss-test">${t('sys.test_btn')}</button>
      </div>
      <div id="ss-test-out" style="font-size:12px;color:var(--text-3);margin-top:10px"></div>
    </div></div>

    <div class="card" style="margin-top:16px"><div class="card-head"><h3>${t('sys.logs')}</h3>
      <div style="display:flex;gap:8px">
        <button class="btn btn-sm" id="ss-logs-view">${t('sys.logs_view')}</button>
        <button class="btn btn-sm" id="ss-logs-dl">${icon('download')} ${t('sys.logs_dl')}</button>
      </div></div><div class="card-body" style="padding-top:6px">
      <div id="ss-logs-out"></div>
    </div></div>

    <div class="card" style="margin-top:16px"><div class="card-head"><h3>${t('sys.backup')}</h3></div><div class="card-body">
      <div class="kv-row">
        <div><div class="k">${t('sys.backup_btn')}</div><div class="d">${t('sys.backup_d')}</div></div>
        <button class="btn" id="ss-backup">${icon('download')} ${t('sys.backup_btn')}</button>
      </div>
    </div></div>`;

  const messageSize = el.querySelector('#ss-message');
  const attachSize = el.querySelector('#ss-attach');
  const quota = el.querySelector('#ss-quota');
  function showLimit() {
    el.querySelector('#ss-message-hint').textContent = t('sys.message_hint', {
      size: r.maxMessageMB, fallback: r.smtpDefaultMB,
    });
  }
  showLimit();
  el.querySelector('#ss-save').addEventListener('click', async () => {
    if (!messageSize.reportValidity() || !attachSize.reportValidity() || !quota.reportValidity()) return;
    const maxMessageMB = messageSize.value === '' ? null : Number(messageSize.value);
    try {
      await API.put('/admin/settings', {
        siteName: el.querySelector('#ss-name').value,
        registration: el.querySelector('#ss-reg').checked,
        adminCode: el.querySelector('#ss-code').value,
        maxAttachmentMB: Number(attachSize.value),
        defaultQuotaMB: Number(quota.value),
        maxMessageMB,
      });
      r.maxMessageMB = maxMessageMB ?? r.smtpDefaultMB;
      showLimit();
      toast(t('sys.saved'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
  });
  el.querySelector('#ss-test').addEventListener('click', async () => {
    const out = el.querySelector('#ss-test-out');
    out.textContent = t('sys.test_sending');
    try {
      const r = await API.post('/admin/smtp-test', { to: el.querySelector('#ss-test-to').value.trim() });
      out.textContent = `✓ ${t('compose.sent')} — ${(r.internal || []).join(', ') || '-'}${r.external?.length ? ' → ' + r.external.join(', ') : ''}`;
    } catch (e) { out.textContent = '✗ ' + e.message; }
  });
  el.querySelector('#ss-backup').addEventListener('click', () => {
    window.open('/api/admin/backup');
  });

  // 日志查看/下载
  el.querySelector('#ss-logs-dl').addEventListener('click', () => window.open('/api/admin/logs/download'));
  el.querySelector('#ss-logs-view').addEventListener('click', async () => {
    const out = el.querySelector('#ss-logs-out');
    out.innerHTML = '<div class="spinner"></div>';
    try {
      const r = await API.get('/admin/logs');
      const m = modal({
        title: `${t('sys.logs')} — ${r.file || t('common.none')}`,
        wide: true,
        body: `<pre style="background:var(--ink);color:#d7e2ff;padding:14px 16px;border-radius:9px;max-height:60vh;overflow:auto;font-size:12px;line-height:1.7;white-space:pre-wrap;word-break:break-all">${esc(r.lines.join('\n'))}</pre>`,
        footer: `<button class="btn" data-close>${t('dom.close')}</button>`,
      });
      out.innerHTML = `${t('sys.logs_view')} ✓ (${r.lines.length} 行)`;
    } catch (e) { out.textContent = '✗ ' + e.message; }
  });
}

// ---------- 全局 AI 助手配置与 AI 智能反垃圾 ----------
async function aiAdminView(el) {
  const r = await API.get('/admin/ai/config');
  const c = r.config || {};
  const st = r.stats || { scanned: 0, flagged: 0, phishing: 0, recent: [] };
  const firstSetup = !c.baseUrl && !c.model && !c.hasKey;
  const preset = detectAiPreset(c.baseUrl);
  const globalActive = !!(c.hasKey && c.baseUrl && c.model && c.enabled);
  const spamActive = !!(globalActive && c.antispamEnabled);

  const globalBadge = globalActive
    ? `<span class="badge badge-green">${t('ai.status_enabled')}</span>`
    : c.hasKey
      ? `<span class="badge badge-amber">${t('ai.status_configured_disabled')}</span>`
      : `<span class="badge">${t('ai.status_not_configured')}</span>`;

  const spamBadge = spamActive
    ? `<span class="badge badge-green">${t('admin_ai.antispam_on')}</span>`
    : `<span class="badge">${t('admin_ai.antispam_off')}</span>`;

  const verdictBadge = (v) => {
    const map = {
      phishing: ['badge-red', t('admin_ai.verdict_phishing')],
      spam: ['badge-amber', t('admin_ai.verdict_spam')],
      promotion: ['badge-blue', t('admin_ai.verdict_promotion')],
      ham: ['badge-green', t('admin_ai.verdict_ham')],
    };
    const [cls, lbl] = map[v] || ['', esc(v || '-')];
    return `<span class="badge ${cls}">${lbl}</span>`;
  };

  el.innerHTML = `
    <div class="card">
      <div class="card-head"><h3>${icon('sparkles')} ${t('admin_ai.global_title')}</h3>${globalBadge}</div>
      <div class="card-body">
        <p style="font-size:12.5px;color:var(--text-2);margin-bottom:16px">${t('admin_ai.global_sub')}</p>
        <div class="field"><label>${t('ai.provider')}</label>
          <select class="input" id="ga-provider">${AI_PRESETS.map(p => `<option value="${p.id}" ${preset === p.id ? 'selected' : ''}>${t('ai.preset_' + p.id)}</option>`).join('')}</select>
        </div>
        <div class="field"><label>${t('ai.baseUrl')}</label>
          <input class="input" id="ga-url" placeholder="${t('ai.baseUrlPh')}" value="${esc(c.baseUrl || '')}">
          <div class="field-hint">${t('ai.baseUrlHint')}</div>
        </div>
        <div class="form-row">
          <div class="field"><label>${t('ai.model')}</label>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <input class="input" id="ga-model" list="ga-models" placeholder="${t('ai.modelPh')}" value="${esc(c.model || '')}" style="flex:1;min-width:160px">
              <button class="btn btn-sm" id="ga-models-btn" type="button">${icon('refresh')} ${t('ai.models_fetch')}</button>
            </div>
            <datalist id="ga-models"></datalist>
            <div id="ga-models-out" class="field-hint" style="word-break:break-all"></div>
          </div>
          <div class="field"><label>${t('ai.apiKey')}${c.hasKey ? `（${esc(c.apiKeyMasked)}）` : ''}</label>
            <input class="input" id="ga-key" type="password" placeholder="${c.hasKey ? t('ai.apiKeyKeep') : 'sk-...'}">
            ${c.hasKey ? `<button class="btn btn-sm" id="ga-clear-key" type="button" style="margin-top:8px">${t('ai.clear_key')}</button>` : ''}
          </div>
        </div>
        <div class="kv-row">
          <div><div class="k">${t('admin_ai.enable_global')}</div><div class="d">${t('admin_ai.enable_global_d')}</div></div>
          <label class="switch"><input type="checkbox" id="ga-enabled" ${c.enabled || firstSetup ? 'checked' : ''}><span class="slider"></span></label>
        </div>
        <div style="display:flex;gap:10px;margin-top:16px;flex-wrap:wrap;align-items:center">
          <button class="btn btn-primary" id="ga-save" type="button">${t('ai.save')}</button>
          <button class="btn" id="ga-test" type="button">${t('ai.test')}</button>
          <span id="ga-test-out" style="font-size:12.5px;color:var(--text-3);word-break:break-all"></span>
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head"><h3>${icon('shield')} ${t('admin_ai.antispam_title')}</h3>${spamBadge}</div>
      <div class="card-body">
        <p style="font-size:12.5px;color:var(--text-2);margin-bottom:14px">${t('admin_ai.antispam_sub')}</p>
        <div class="kv-row">
          <div><div class="k">${t('admin_ai.antispam_enable')}</div><div class="d">${t('admin_ai.antispam_enable_d')}</div></div>
          <label class="switch"><input type="checkbox" id="ga-spam-en" ${c.antispamEnabled ? 'checked' : ''}><span class="slider"></span></label>
        </div>
        <div class="form-row" style="margin-top:14px">
          <div class="field"><label for="ga-spam-mode">${t('admin_ai.antispam_mode')}</label>
            <select class="input" id="ga-spam-mode">
              <option value="balanced" ${c.antispamMode === 'balanced' ? 'selected' : ''}>${t('admin_ai.mode_balanced')}</option>
              <option value="strict" ${c.antispamMode === 'strict' ? 'selected' : ''}>${t('admin_ai.mode_strict')}</option>
              <option value="conservative" ${c.antispamMode === 'conservative' ? 'selected' : ''}>${t('admin_ai.mode_conservative')}</option>
            </select>
          </div>
          <div class="field"><label for="ga-spam-timeout">${t('admin_ai.antispam_timeout')}</label>
            <input class="input" id="ga-spam-timeout" type="number" min="3" max="30" step="1" value="${Math.round((c.antispamTimeoutMs || 12000) / 1000)}">
            <div class="field-hint">${t('admin_ai.antispam_timeout_d')}</div>
          </div>
        </div>
        <div class="kv-row">
          <div><div class="k">${t('admin_ai.skip_trusted')}</div><div class="d">${t('admin_ai.skip_trusted_d')}</div></div>
          <label class="switch"><input type="checkbox" id="ga-spam-skip" ${c.antispamSkipTrusted !== false ? 'checked' : ''}><span class="slider"></span></label>
        </div>
        <div style="margin-top:14px">
          <button class="btn btn-primary" id="ga-spam-save" type="button">${t('admin_ai.antispam_save')}</button>
        </div>

        <div class="stat-grid ai-spam-kpis" style="margin-top:18px;margin-bottom:14px">
          <div class="stat-card"><div class="label">${icon('sparkles')} ${t('admin_ai.stat_scanned')}</div><div class="value">${st.scanned}</div></div>
          <div class="stat-card"><div class="label">${icon('ban')} ${t('admin_ai.stat_flagged')}</div><div class="value">${st.flagged}</div></div>
          <div class="stat-card"><div class="label">${icon('alert')} ${t('admin_ai.stat_phishing')}</div><div class="value">${st.phishing}</div></div>
        </div>

        ${st.recent.length ? `<div class="table-wrap"><table class="table adm-table">
          <thead><tr><th>${t('admin_ai.col_mail')}</th><th>${t('admin_ai.col_verdict')}</th><th>${t('admin_ai.col_delta')}</th><th>${t('admin_ai.col_reason')}</th><th>${t('audit.time')}</th></tr></thead>
          <tbody>${st.recent.map(item => {
            const ai = item.ai || {};
            const delta = Number(ai.scoreDelta ?? 0);
            const deltaStr = (delta >= 0 ? '+' : '') + delta.toFixed(1);
            return `<tr>
              <td class="m-primary"><div style="font-weight:600;word-break:break-word">${esc(item.subject || '(无主题)')}</div>
                <div class="m-sub" style="font-size:11.5px;color:var(--text-3);word-break:break-all">${esc(item.from)} → ${esc(item.to)}</div></td>
              <td data-label="${esc(t('admin_ai.col_verdict'))}">${verdictBadge(ai.verdict)} ${ai.confidence !== undefined ? `<span style="font-size:11.5px;color:var(--text-3)">${Math.round(ai.confidence * 100)}%</span>` : ''}</td>
              <td data-label="${esc(t('admin_ai.col_delta'))}"><span class="badge ${delta >= 3 ? 'badge-red' : delta > 0 ? 'badge-amber' : 'badge-green'}">${deltaStr}</span></td>
              <td data-label="${esc(t('admin_ai.col_reason'))}" class="m-wrap-text" style="max-width:260px;font-size:12px;color:var(--text-2)">${esc(ai.reason || '-')}</td>
              <td data-label="${esc(t('audit.time'))}" style="font-size:12px;white-space:nowrap">${fmtFull(item.deliveredAt)}</td>
            </tr>`;
          }).join('')}</tbody>
        </table></div>` : `<div class="field-hint" style="text-align:center;padding:12px 0">${t('admin_ai.recent_empty')}</div>`}
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head">
        <h3>${icon('alert')} ${t('admin_ai.test_title')}</h3>
        <button class="btn btn-sm" id="gat-sample" type="button">${t('admin_ai.test_sample')}</button>
      </div>
      <div class="card-body">
        <p style="font-size:12.5px;color:var(--text-2);margin-bottom:12px">${t('admin_ai.test_sub')}</p>
        <div class="form-row">
          <div class="field"><label>${t('admin_ai.test_from')}</label><input class="input" id="gat-from" placeholder="security@fake-bank-verify.xyz"></div>
          <div class="field"><label>${t('admin_ai.test_auth')}</label><input class="input" id="gat-auth" value="spf=fail dkim=none dmarc=fail"></div>
        </div>
        <div class="field"><label>${t('admin_ai.test_subject')}</label><input class="input" id="gat-subj" placeholder="${esc(t('admin_ai.test_subject_ph'))}"></div>
        <div class="field"><label>${t('admin_ai.test_body')}</label><textarea class="input" id="gat-body" style="min-height:92px" placeholder="${esc(t('admin_ai.test_body_ph'))}"></textarea></div>
        <button class="btn btn-primary" id="gat-run" type="button">${icon('sparkles')} ${t('admin_ai.test_run')}</button>
        <div id="gat-out" style="margin-top:12px"></div>
      </div>
    </div>`;

  const collectPayload = (keyValue) => ({
    baseUrl: el.querySelector('#ga-url').value,
    model: el.querySelector('#ga-model').value,
    apiKey: keyValue === undefined ? el.querySelector('#ga-key').value : keyValue,
    enabled: el.querySelector('#ga-enabled').checked,
    antispamEnabled: el.querySelector('#ga-spam-en').checked,
    antispamMode: el.querySelector('#ga-spam-mode').value,
    antispamSkipTrusted: el.querySelector('#ga-spam-skip').checked,
    antispamTimeoutMs: Math.min(30, Math.max(3, Number(el.querySelector('#ga-spam-timeout').value) || 12)) * 1000,
  });

  el.querySelector('#ga-provider').addEventListener('change', (e) => {
    const p = AI_PRESETS.find(x => x.id === e.target.value);
    if (!p || p.id === 'custom') return;
    el.querySelector('#ga-url').value = p.baseUrl;
    el.querySelector('#ga-model').value = p.model;
  });

  const saveAll = async () => {
    try {
      await API.put('/admin/ai/config', collectPayload());
      toast(t('ai.saved'), 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  };
  el.querySelector('#ga-save').addEventListener('click', saveAll);
  el.querySelector('#ga-spam-save').addEventListener('click', saveAll);
  el.querySelector('#ga-key').addEventListener('keydown', e => { if (e.key === 'Enter') saveAll(); });

  el.querySelector('#ga-clear-key')?.addEventListener('click', async () => {
    if (!confirm(t('ai.clear_confirm'))) return;
    try {
      await API.put('/admin/ai/config', collectPayload(null));
      toast(t('ai.cleared'), 'ok');
      renderSection();
    } catch (e) { toast(e.message, 'err'); }
  });

  el.querySelector('#ga-models-btn').addEventListener('click', async () => {
    const out = el.querySelector('#ga-models-out');
    const btn = el.querySelector('#ga-models-btn');
    out.textContent = t('ai.models_loading');
    out.style.color = 'var(--text-3)';
    btn.disabled = true;
    try {
      await API.put('/admin/ai/config', collectPayload());
      const res = await API.get('/admin/ai/models');
      const list = Array.isArray(res.models) ? res.models : [];
      el.querySelector('#ga-models').innerHTML = list.map(id => `<option value="${esc(id)}"></option>`).join('');
      out.textContent = t('ai.models_ok', { count: list.length });
      out.style.color = 'var(--success)';
    } catch (e) {
      out.textContent = '✗ ' + t('ai.models_fail') + '：' + e.message;
      out.style.color = 'var(--danger)';
    } finally { btn.disabled = false; }
  });

  el.querySelector('#ga-test').addEventListener('click', async () => {
    const out = el.querySelector('#ga-test-out');
    out.textContent = t('ai.testing');
    out.style.color = 'var(--text-3)';
    try {
      await API.put('/admin/ai/config', collectPayload());
      const res = await API.post('/admin/ai/test');
      out.textContent = `✓ ${t('ai.test_ok')} · ${res.model || ''} · ${t('ai.test_latency', { ms: res.latencyMs ?? 0 })} · ${t('ai.test_endpoint')}: ${res.endpoint || ''}`;
      out.style.color = 'var(--success)';
    } catch (e) {
      out.textContent = '✗ ' + e.message;
      out.style.color = 'var(--danger)';
    }
  });

  el.querySelector('#gat-sample').addEventListener('click', () => {
    el.querySelector('#gat-from').value = 'security-alert@paypa1-account-verify.xyz';
    el.querySelector('#gat-auth').value = 'spf=fail dkim=none dmarc=fail';
    el.querySelector('#gat-subj').value = '【紧急通知】您的账号异常即将冻结，请 24 小时内点击验证';
    el.querySelector('#gat-body').value = '尊敬的用户：系统检测到您的账号在异地异常登录，如未在 24 小时内完成实名认证与密码核验，资金将被永久锁定。请立即访问 http://paypa1-account-verify.xyz/login 提交您的账号密码与验证码。';
  });

  el.querySelector('#gat-run').addEventListener('click', async () => {
    const out = el.querySelector('#gat-out');
    const btn = el.querySelector('#gat-run');
    btn.disabled = true;
    out.innerHTML = `<div class="field-hint">${t('ai.testing')}</div>`;
    try {
      const res = await API.post('/admin/ai/antispam-test', {
        from: el.querySelector('#gat-from').value.trim(),
        authResults: el.querySelector('#gat-auth').value.trim(),
        subject: el.querySelector('#gat-subj').value.trim(),
        text: el.querySelector('#gat-body').value.trim(),
      });
      const x = res.result || {};
      const delta = Number(x.scoreDelta ?? 0);
      out.innerHTML = `<div class="ai-antispam-result">
        <div class="aar-head">
          ${verdictBadge(x.verdict)}
          <span class="badge ${delta >= 3 ? 'badge-red' : delta > 0 ? 'badge-amber' : 'badge-green'}">${t('admin_ai.col_delta')}: ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}</span>
          <span class="badge">${t('admin_ai.confidence')}: ${Math.round((x.confidence ?? 0) * 100)}%</span>
          <span class="badge">${esc(x.category || '-')}</span>
          <span style="font-size:12px;color:var(--text-3);margin-inline-start:auto">${esc(x.model || '')} · ${x.latencyMs ?? 0}ms</span>
        </div>
        <div class="aar-reason">${esc(x.reason || '-')}</div>
      </div>`;
    } catch (e) {
      out.innerHTML = `<div style="color:var(--danger);font-size:12.5px">✗ ${esc(e.message)}</div>`;
    } finally { btn.disabled = false; }
  });
}
