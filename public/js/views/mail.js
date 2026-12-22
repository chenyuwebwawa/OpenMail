// 邮箱视图：三栏布局（文件夹 / 列表 / 阅读）+ 批量操作 + 拖拽 + 搜索（i18n 已接入）
import { API, icon, toast, esc, fmtDate, fmtFull, fmtBytes, avatarHtml, displayNameOf } from '../api.js';
import { t } from '../i18n.js';
import { aiBar, bindReadAI } from '../ai-tools.js';
import { sanitizeHtml } from '../mail-content.js';
import { openCompose } from './compose.js';

const FOLDER_ICONS = { inbox: 'inbox', sent: 'send', drafts: 'draft', trash: 'trash', junk: 'junk', archive: 'archive', custom: 'folder' };

const state = {
  folders: [],
  folderId: null,
  messages: [],
  selected: new Set(),
  current: null,
  search: '',
  starredOnly: false,
  unreadOnly: false,
  page: 1,
  total: 0,
  pollTimer: null,
  listVersion: 0,
  readVersion: 0,
  showJunk: false,
};

// 全局刷新事件（写信用）
if (!window._omRefreshBound) {
  window._omRefreshBound = true;
  document.addEventListener('mail:refresh', () => {
    loadFolders().catch(() => {});
    loadMessages().catch(() => {});
  });
}

function folderName(f) {
  return f.type === 'custom' ? f.name : t('folder.' + f.type);
}

export function render(main, route, params) {
  Object.assign(state, { folderId: null, messages: [], search: '', page: 1, starredOnly: false, showJunk: false });
  state.readVersion++;
  state.listVersion++;
  state.selected = new Set();
  state.current = null;
  main.innerHTML = `<div class="mail-layout" id="mail-layout">
    <aside class="folder-pane" id="folder-pane"></aside>
    <section class="list-pane" id="list-pane"></section>
    <section class="read-pane" id="read-pane"></section>
  </div>`;

  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    if (document.hidden || !document.getElementById('folder-pane')) return;
    try { await loadFolders(); } catch {}
  }, 25000);

  return (async () => {
    await loadFolders();
    if (params === 'starred') {
      const starredF = state.folders.find(f => f.type === 'inbox');
      state.folderId = starredF?.id;
      state.starredOnly = true;
    } else {
      const inbox = state.folders.find(f => f.type === 'inbox');
      state.folderId = inbox?.id;
    }
    renderFolders();
    renderRead();
    await loadMessages();
  })();
}

// ---------- 文件夹 ----------
async function loadFolders() {
  const r = await API.get('/folders');
  state.folders = r.folders;
  renderFolders();
}

function renderFolders() {
  const pane = document.getElementById('folder-pane');
  if (!pane) return;
  const sys = state.folders.filter(f => f.type !== 'custom');
  const custom = state.folders.filter(f => f.type === 'custom');
  const item = (f) => `
    <div class="folder-item ${f.id === state.folderId ? 'active' : ''}" data-fid="${f.id}" data-drop="1" title="${esc(folderName(f))}">
      ${icon(FOLDER_ICONS[f.type] || 'folder')}
      <span class="fname">${esc(folderName(f))}</span>
      ${f.type === 'custom' ? `<span class="factions"><button data-del="${f.id}" title="${t('mail.delete')}">${icon('trash')}</button></span>` : ''}
      ${f.unread > 0 && f.type !== 'drafts' && f.type !== 'sent' && f.type !== 'trash' ? `<span class="ucount">${f.unread}</span>` : ''}
      ${f.type === 'drafts' && f.total > 0 ? `<span class="badge">${f.total}</span>` : ''}
    </div>`;
  pane.innerHTML = `
    <div class="folder-head"><span>${t('mail.folders')}</span><span style="display:flex;gap:4px"><button class="btn btn-ghost btn-icon btn-sm" id="new-folder" title="${t('mail.new_folder')}">${icon('plus')}</button><button class="btn btn-ghost btn-icon btn-sm m-back" id="m-close-folders" title="${t('contacts.cancel')}">${icon('x')}</button></span></div>
    <div class="folder-list">
      ${sys.map(item).join('')}
      ${custom.length ? `<div class="folder-sep"></div>${custom.map(item).join('')}` : ''}
    </div>`;

  pane.querySelectorAll('.folder-item').forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-del]')) return;
      document.getElementById('mail-layout')?.classList.remove('folder-open');
      switchFolder(parseInt(el.dataset.fid));
    });
    el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('drop-target'); });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', async (e) => {
      e.preventDefault();
      el.classList.remove('drop-target');
      const ids = [...state.selected];
      if (!ids.length) return;
      await API.post('/messages/batch', { ids, action: 'move', folderId: parseInt(el.dataset.fid) });
      toast(t('toast.moved', { n: ids.length }), 'ok');
      state.selected.clear();
      await Promise.all([loadFolders(), loadMessages()]);
      renderRead();
    });
  });
  pane.querySelectorAll('[data-del]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const fid = parseInt(btn.dataset.del);
      const f = state.folders.find(x => x.id === fid);
      if (!confirm(t('confirm.del_folder', { name: f.name }))) return;
      await API.del('/folders/' + fid);
      toast(t('toast.folder_deleted'), 'ok');
      if (state.folderId === fid) {
        const inbox = state.folders.find(x => x.type === 'inbox');
        await switchFolder(inbox.id);
      }
      loadFolders();
    });
  });
  pane.querySelector('#m-close-folders').addEventListener('click', () => document.getElementById('mail-layout')?.classList.remove('folder-open'));
  pane.querySelector('#new-folder').addEventListener('click', () => {
    const name = prompt(t('prompt.folder_name'));
    if (!name || !name.trim()) return;
    API.post('/folders', { name: name.trim() }).then(() => { toast(t('toast.folder_created'), 'ok'); loadFolders(); }).catch(e => toast(e.message, 'err'));
  });
}

async function switchFolder(fid) {
  state.folderId = fid;
  state.messages = [];
  state.readVersion++;
  state.showJunk = false;
  state.selected.clear();
  state.search = '';
  state.starredOnly = false;
  state.unreadOnly = false;
  state.page = 1;
  state.current = null;
  renderFolders();
  renderList();
  renderRead();
  await loadMessages();
}

// ---------- 列表 ----------
async function loadMessages() {
  const version = ++state.listVersion;
  try {
    const q = state.search ? `&q=${encodeURIComponent(state.search)}` : '';
    const r = await API.get(`/messages?folderId=${state.folderId || ''}&page=${state.page}&pageSize=50${q}${state.starredOnly ? '&starred=1' : ''}${state.unreadOnly ? '&unread=1' : ''}`);
    if (state.listVersion !== version) return;
    state.selected = new Set(r.messages.filter(m => state.selected.has(m.id)).map(m => m.id));
    if (r.searchAll) {
      state.messages = r.messages;
      state.total = r.messages.length;
    } else {
      state.messages = r.messages;
      state.total = r.total;
      if (r.folder) {
        state.folderId = r.folder.id;
        renderFolders();
      }
    }
  } catch (e) { toast(e.message, 'err'); return; }
  renderList();
}

function renderList() {
  const pane = document.getElementById('list-pane');
  if (!pane) return;
  const folder = state.folders.find(f => f.id === state.folderId);
  const isDrafts = !state.search && folder?.type === 'drafts';
  const folded = state.search ? state.messages.filter(m => m.folder_type === 'junk') : [];
  const normal = folded.length ? state.messages.filter(m => m.folder_type !== 'junk') : state.messages;
  const visible = state.showJunk ? state.messages : normal;
  const allSel = visible.length > 0 && visible.every(m => state.selected.has(m.id));
  const junkAction = state.search ? '' : reportButton(folder?.type, true);

  pane.innerHTML = `
    <div class="list-toolbar">
      <div class="row">
        <button class="btn btn-icon btn-ghost m-folders" id="m-folders" title="${t('mail.folders')}">${icon('folder')}</button>
        <button class="btn btn-primary" id="compose-btn" style="flex-shrink:0" title="${t('mail.compose')}">${icon('plus')} ${t('mail.compose')}</button>
        <div class="search-box">${icon('search')}<input class="input" id="search-input" placeholder="${t('mail.search')}" value="${esc(state.search)}"></div>
        <button class="btn btn-icon btn-ghost" id="refresh" title="${t('admin.refresh')}">${icon('refresh')}</button>
      </div>
      <div class="batch-bar">
        <button class="btn btn-sm" id="sel-all">${allSel ? t('mail.select_all') + ' ✓' : t('mail.select_all')}</button>
        <button class="btn btn-sm" id="f-star" title="${t('mail.star_filter')}">${icon('star')}</button>
        <div class="sep"></div>
        ${batchBtns(isDrafts)}${junkAction}
      </div>
    </div>
    <div class="msg-list" id="msg-list">
      ${state.messages.length ? normal.map(rowHtml).join('') : emptyHtml()}
      ${folded.length ? `<button class="junk-toggle" id="show-junk" aria-expanded="${state.showJunk}">
        ${icon('junk')} ${t(state.showJunk ? 'mail.hide_junk' : 'mail.show_junk', { n: folded.length })}
      </button>${state.showJunk ? folded.map(rowHtml).join('') : ''}` : ''}
    </div>
    <button class="compose-fab" id="compose-fab" title="${t('mail.compose')}">${icon('plus')}</button>
    <div class="list-foot">
      <span>${t('mail.count', { n: state.total })}</span>
      <span style="display:flex;gap:6px">
        <button class="btn btn-sm btn-ghost" id="prev" ${state.page <= 1 ? 'disabled' : ''}>${t('mail.page_prev')}</button>
        <button class="btn btn-sm btn-ghost" id="next" ${state.search || state.page * 50 >= state.total ? 'disabled' : ''}>${t('mail.page_next')}</button>
      </span>
    </div>`;

  // 事件
  pane.querySelector('#refresh').addEventListener('click', () => loadMessages());
  pane.querySelector('#compose-btn').addEventListener('click', () => openCompose({ mode: 'new' }));
  pane.querySelector('#compose-fab').addEventListener('click', () => openCompose({ mode: 'new' }));
  pane.querySelector('#m-folders').addEventListener('click', () => document.getElementById('mail-layout')?.classList.toggle('folder-open'));
  const si = pane.querySelector('#search-input');
  let deb;
  const search = () => {
    if (!si.isConnected) return;
    state.search = si.value.trim();
    state.page = 1;
    state.showJunk = false;
    state.selected.clear();
    loadMessages();
  };
  si.addEventListener('input', () => {
    clearTimeout(deb);
    deb = setTimeout(search, 350);
  });
  si.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { clearTimeout(deb); search(); }
  });
  pane.querySelector('#show-junk')?.addEventListener('click', () => {
    state.showJunk = !state.showJunk;
    if (!state.showJunk) folded.forEach(m => state.selected.delete(m.id));
    renderList();
  });
  pane.querySelector('#sel-all').addEventListener('click', () => {
    if (allSel) state.selected.clear();
    else visible.forEach(m => state.selected.add(m.id));
    renderList();
  });
  pane.querySelector('#f-star').addEventListener('click', () => { state.starredOnly = !state.starredOnly; state.page = 1; loadMessages(); });
  bindBatchBtns(pane, isDrafts);
  pane.querySelector('#prev').addEventListener('click', () => { state.page--; loadMessages(); });
  pane.querySelector('#next').addEventListener('click', () => { state.page++; loadMessages(); });

  pane.querySelectorAll('.msg-item').forEach(el => {
    const id = parseInt(el.dataset.id);
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-star]') || e.target.closest('[data-check]')) return;
      openMessage(id);
    });
    el.addEventListener('dragstart', (e) => {
      if (!state.selected.has(id)) { state.selected.clear(); state.selected.add(id); renderList(); }
      e.dataTransfer.setData('text/plain', String(id));
    });
    el.draggable = true;
  });
  pane.querySelectorAll('[data-check]').forEach(cb => {
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = parseInt(cb.dataset.check);
      cb.checked ? state.selected.add(id) : state.selected.delete(id);
      cb.closest('.msg-item').classList.toggle('selected', cb.checked);
      const c = pane.querySelector('#sel-count');
      if (c) c.textContent = state.selected.size ? t('mail.selected', { n: state.selected.size }) : '';
    });
  });
  pane.querySelectorAll('[data-star]').forEach(st => {
    st.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = parseInt(st.dataset.star);
      const m = state.messages.find(x => x.id === id);
      await API.post(`/messages/${id}/flags`, { is_starred: !m.is_starred });
      m.is_starred = m.is_starred ? 0 : 1;
      renderList();
      loadFolders();
    });
  });
}

function reportButton(type, batch = false) {
  if (!['junk', 'inbox', 'archive', 'custom'].includes(type)) return '';
  const action = type === 'junk' ? 'not_junk' : 'junk';
  return `<button class="btn btn-sm" ${batch ? 'data-batch' : 'data-report'}="${action}" title="${esc(t('mail.' + action + '_hint'))}">
    ${icon(type === 'junk' ? 'inbox' : 'junk')} ${t('mail.' + action)}
  </button>`;
}

async function report(ids, action) {
  try {
    const r = await API.post('/messages/batch', { ids, action });
    if (ids.includes(state.current?.id)) {
      state.current = null;
      closeMobileRead();
      renderRead();
    }
    state.selected.clear();
    await Promise.all([loadFolders(), loadMessages()]);
    toast(t('mail.' + action + '_done', { n: r.changed }), 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

function batchBtns(isDrafts) {
  return `
    <button class="btn btn-sm" data-batch="read">${icon('check')} ${t('mail.read')}</button>
    <button class="btn btn-sm" data-batch="unread">${t('mail.unread')}</button>
    ${isDrafts
      ? `<div class="sep"></div><button class="btn btn-sm" data-batch="delete_forever">${t('mail.delete')}</button>`
      : `<div class="sep"></div>
         <button class="btn btn-sm" data-batch="star">${icon('star')} ${t('mail.star')}</button>
         <button class="btn btn-sm" data-batch="trash">${icon('trash')} ${t('mail.delete')}</button>`}
    <span id="sel-count" style="color:var(--text-3);font-size:12px"></span>`;
}
function bindBatchBtns(pane, isDrafts) {
  const updCount = () => { const c = pane.querySelector('#sel-count'); if (c) c.textContent = state.selected.size ? t('mail.selected', { n: state.selected.size }) : ''; };
  updCount();
  pane.querySelectorAll('[data-batch]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const ids = [...state.selected];
      if (!ids.length) return toast(t('mail.pick'), 'err');
      const action = btn.dataset.batch;
      if (action === 'junk' || action === 'not_junk') return report(ids, action);
      if (action === 'delete_forever' && !confirm(t('confirm.delete_drafts', { n: ids.length }))) return;
      if (action === 'trash' && !confirm(t('confirm.move_trash', { n: ids.length }))) return;
      await API.post('/messages/batch', { ids, action });
      state.selected.clear();
      await Promise.all([loadFolders(), loadMessages()]);
      renderRead();
      toast(t('toast.batch_done'), 'ok');
    });
  });
}

function rowHtml(m) {
  const folder = state.folders.find(f => f.id === state.folderId);
  const isDraft = m.is_draft;
  const junk = (m.folder_type || folder?.type) === 'junk';
  const subject = m.subject || t('mail.no_subject');
  return `
    <div class="msg-item ${m.is_read ? '' : 'unread'} ${state.selected.has(m.id) ? 'selected' : ''}" data-id="${m.id}">
      <input type="checkbox" data-check="${m.id}" ${state.selected.has(m.id) ? 'checked' : ''} style="margin-top:4px;accent-color:var(--primary)">
      <div class="m-flags">
        <button class="star ${m.is_starred ? '' : 'off'}" data-star="${m.id}" title="${t('mail.star')}">${icon('star')}</button>
        ${m.has_attachments ? `<span class="atch" title="${t('compose.attach')}">${icon('paperclip')}</span>` : ''}
        ${m.send_status === 'queued' ? `<span class="atch" title="${t('compose.schedule')}">${icon('clock')}</span>` : ''}
        ${m.send_status === 'failed' ? `<span class="atch" style="color:var(--danger)" title="${t('mail.sched_failed')}">${icon('alert')}</span>` : ''}
      </div>
      ${avatarHtml(isDraft ? t('mail.draft_label').slice(0, 1) : displayNameOf(m), 'avatar-sm')}
      <div class="m-main">
        <div class="m-top">
          <span class="m-from">${isDraft ? esc(t('folder.draft_prefix')) : ''}${esc(isDraft ? subject : displayNameOf(m))}</span>
          <span class="m-date">${fmtDate(m.scheduled_at || m.delivered_at)}</span>
        </div>
        <div class="m-subject">${esc(subject)}</div>
        ${junk ? '' : `<div class="m-snip">${esc(m.snippet || '')}</div>`}
      </div>
    </div>`;
}

function emptyHtml() {
  return `<div class="empty-state">${icon('mail')}<div>${t('mail.nomail')}</div><div style="font-size:12px">${t('mail.nomail_hint')}</div></div>`;
}

// ---------- 阅读 ----------
async function openMessage(id, peek = false) {
  const version = ++state.readVersion;
  try {
    const r = await API.get(`/messages/${id}${peek ? '?peek=1' : ''}`);
    if (state.readVersion !== version) return;
    state.current = r.message;
    if (window.matchMedia('(max-width: 768px)').matches) {
      document.getElementById('mail-layout')?.classList.add('reading');
    }
    if (!state.search) {
      const m = state.messages.find(x => x.id === id);
      if (m && !m.is_read) { m.is_read = 1; renderList(); loadFolders(); }
    }
    renderRead();
  } catch (e) { toast(e.message, 'err'); }
}

function closeMobileRead() {
  document.getElementById('mail-layout')?.classList.remove('reading');
}

function messageContent(m, junk) {
  const html = m.body_html ? sanitizeHtml(m.body_html, { attachments: m.attachments, junk })
    : '<pre style="white-space:pre-wrap;font-family:inherit">' + esc(m.body_text || t('mail.empty_mail')) + '</pre>';
  const files = (m.attachments || []).filter(a => !a.is_inline);
  return `<div class="read-content" id="read-content">${html}</div>
    ${files.length ? `<div class="atch-list">${files.map(a => `
      <div class="atch-item">${icon('file')}
        <div class="meta"><div class="n">${esc(a.filename)}</div><div class="s">${fmtBytes(a.size)}</div></div>
        <a class="btn btn-icon btn-ghost" href="/api/attachments/${a.id}/download" title="${t('compose.attach')}">${icon('download')}</a>
      </div>`).join('')}</div>` : ''}`;
}

function authLabel(value) {
  if (!value || value === 'unavailable' || value === 'authentication unavailable' || value.includes('undefined=undefined')) return t('mail.auth_unknown');
  return value;
}

function renderRead() {
  const pane = document.getElementById('read-pane');
  if (!pane) return;
  const m = state.current;
  if (!m) {
    pane.innerHTML = `<div class="empty-state" style="height:100%">${icon('mail')}<div>${t('mail.pick')}</div></div>`;
    return;
  }
  const folder = state.folders.find(f => f.id === m.folder_id);
  const isDraft = !!m.is_draft;
  const junk = folder?.type === 'junk';
  m.isJunk = junk;
  const reason = (m.spam_reason || '').split(':')[0];
  const why = reason ? t('mail.reason_' + reason) : t('folder.junk');
  const scheduled = m.is_draft && m.scheduled_at && m.send_status === '';

  pane.innerHTML = `
    <div class="read-toolbar">
      <button class="btn btn-sm btn-icon m-back" id="a-back" title="${t('mail.pick')}">${icon('arrowleft')}</button>
      ${isDraft ? `
        <button class="btn btn-primary btn-sm" id="a-edit">${icon('draft')} ${t('compose.title_draft')}</button>
        ${scheduled ? `<span class="badge badge-blue">${icon('clock')} ${t('mail.scheduled', { time: fmtFull(m.scheduled_at) })}</span>` : ''}
        ${m.send_status === 'failed' ? `<span class="badge badge-red" title="${esc(m.send_error)}">${t('mail.sched_failed')}</span>` : ''}
      ` : `
        <button class="btn btn-sm" id="a-reply">${icon('reply')} ${t('mail.reply')}</button>
        <button class="btn btn-sm" id="a-replyall">${t('mail.replyall')}</button>
        <button class="btn btn-sm" id="a-forward">${icon('forward')} ${t('mail.forward')}</button>
        <div class="sep" style="width:1px;height:18px;background:var(--border)"></div>
        ${reportButton(folder?.type)}
        <button class="btn btn-sm btn-icon" id="a-star" title="${t('mail.star')}"><span class="bl">${t('mail.star')}</span>${icon('star')}</button>
        <button class="btn btn-sm btn-icon" id="a-unread" title="${t('mail.mark_unread')}"><span class="bl">${t('mail.unread')}</span>${icon('check')}</button>
        <button class="btn btn-sm btn-icon" id="a-archive" title="${t('mail.archive')}"><span class="bl">${t('mail.archive')}</span>${icon('archive')}</button>
        <button class="btn btn-sm btn-icon" id="a-trash" title="${t('mail.delete')}"><span class="bl">${t('mail.delete')}</span>${icon('trash')}</button>
      `}
    </div>
    <div class="read-body">
      <div class="read-head">
        <h2>${esc(m.subject || t('mail.no_subject'))}</h2>
        <div class="rh-top">
          ${avatarHtml(isDraft ? t('mail.draft_label').slice(0, 1) : displayNameOf(m))}
          <div class="rh-meta">
            <div class="rh-line"><b>${isDraft ? t('mail.draft_label') : esc(displayNameOf(m))}</b> ${isDraft ? '' : `&lt;${esc(m.from_addr)}&gt;`}</div>
            <div class="rh-line">${t('mail.receiver')}: ${esc(m.to_addrs || '-')}${m.cc_addrs ? ' · ' + t('mail.cc') + ': ' + esc(m.cc_addrs) : ''}</div>
            <div class="rh-line">${fmtFull(m.scheduled_at || m.delivered_at)}${m.size ? ' · ' + fmtBytes(m.size) : ''}</div>
          </div>
        </div>
      </div>
      ${!isDraft && m.auth_results ? `<div class="auth-line">${esc(authLabel(m.auth_results))}</div>` : ''}
      ${junk ? `<div class="junk-warn">${icon('alert')}<span>${esc(why)} · ${t('mail.junk_warn', { score: Number(m.spam_score).toFixed(1) })}</span></div>
        <button class="btn btn-sm" id="expand-junk" aria-expanded="false">${t('mail.expand')}</button>` : ''}
      <div id="mail-details" ${junk ? 'hidden' : ''}></div>
    </div>`;

  const details = pane.querySelector('#mail-details');
  const showDetails = () => {
    details.hidden = false;
    if (details.childElementCount) return;
    details.innerHTML = (isDraft ? '' : aiBar()) + messageContent(m, junk);
    if (!isDraft) bindReadAI(details, m, generated => openCompose({ mode: 'reply', msg: m, generated }));
  };
  if (!junk) showDetails();
  pane.querySelector('#expand-junk')?.addEventListener('click', e => {
    if (details.hidden) showDetails();
    else details.hidden = true;
    e.currentTarget.textContent = t(details.hidden ? 'mail.expand' : 'mail.collapse');
    e.currentTarget.setAttribute('aria-expanded', String(!details.hidden));
  });
  pane.querySelector('[data-report]')?.addEventListener('click', e => report([m.id], e.currentTarget.dataset.report));

  const star = pane.querySelector('#a-star');
  if (star) {
    star.style.color = m.is_starred ? 'var(--star)' : '';
    star.addEventListener('click', async () => {
      await API.post(`/messages/${m.id}/flags`, { is_starred: !m.is_starred });
      m.is_starred = m.is_starred ? 0 : 1;
      renderRead(); loadFolders();
    });
    pane.querySelector('#a-reply').addEventListener('click', () => openCompose({ mode: 'reply', msg: m }));
    pane.querySelector('#a-replyall').addEventListener('click', () => openCompose({ mode: 'replyall', msg: m }));
    pane.querySelector('#a-forward').addEventListener('click', () => openCompose({ mode: 'forward', msg: m }));
    pane.querySelector('#a-unread').addEventListener('click', async () => {
      await API.post(`/messages/${m.id}/read`, { read: false });
      state.current = null;
      renderRead(); loadMessages(); loadFolders();
    });
    pane.querySelector('#a-archive').addEventListener('click', async () => {
      const arc = state.folders.find(f => f.type === 'archive');
      await API.post('/messages/batch', { ids: [m.id], action: 'move', folderId: arc.id });
      state.current = null;
      toast(t('toast.archived'), 'ok');
      renderRead(); loadMessages(); loadFolders();
    });
    pane.querySelector('#a-trash').addEventListener('click', async () => {
      await API.post('/messages/batch', { ids: [m.id], action: 'trash' });
      state.current = null;
      toast(t('toast.trashed'), 'ok');
      renderRead(); loadMessages(); loadFolders();
    });
  }
  const edit = pane.querySelector('#a-edit');
  if (edit) {
    edit.addEventListener('click', () => openCompose({ mode: 'draft', msg: m }));
  }
  pane.querySelector('#a-back').addEventListener('click', () => {
    closeMobileRead();
    state.current = null;
    renderRead();
  });
}

export function gotoFolder(type) {
  const f = state.folders.find(x => x.type === type);
  if (f) switchFolder(f.id);
}
export function refreshAll() { loadFolders(); loadMessages(); }
