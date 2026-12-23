// 邮箱视图：三栏布局（文件夹 / 列表 / 阅读）+ 批量操作 + 拖拽 + 搜索 + 定时发送 + 订阅管理（i18n 已接入）
import { API, icon, toast, esc, modal, copyText, fmtDate, fmtFull, fmtBytes, avatarHtml, displayNameOf } from '../api.js';
import { t } from '../i18n.js';
import { aiBar, bindReadAI, openInboxDigestModal } from '../ai-tools.js';
import { sanitizeHtml } from '../mail-content.js';
import { openCompose, openSchedulePicker, fmtCountdown } from './compose.js';

const FOLDER_ICONS = { inbox: 'inbox', sent: 'send', drafts: 'draft', trash: 'trash', junk: 'junk', archive: 'archive', custom: 'folder' };

const state = {
  folders: [],
  folderId: null,
  viewMode: 'folder', // 'folder' | 'scheduled' | 'subscriptions'
  scheduledCount: 0,
  messages: [],
  selected: new Set(),
  current: null,
  search: '',
  correspondent: '',
  starredOnly: false,
  unreadOnly: false,
  page: 1,
  total: 0,
  pollTimer: null,
  listVersion: 0,
  readVersion: 0,
  showJunk: false,
  subFilter: 'active',
  subSort: 'count',
  subSearch: '',
  subData: null,
};

// 全局刷新事件（写信用）
if (!window._omRefreshBound) {
  window._omRefreshBound = true;
  document.addEventListener('mail:refresh', () => {
    loadFolders().catch(() => {});
    if (state.viewMode === 'subscriptions') loadSubscriptions().catch(() => {});
    else loadMessages().catch(() => {});
  });
  window.addEventListener('hashchange', () => closeMoreMenu());
}

function folderName(f) {
  return f.type === 'custom' ? f.name : t('folder.' + f.type);
}

export function render(main, route, params) {
  Object.assign(state, { folderId: null, viewMode: 'folder', messages: [], search: '', correspondent: '', page: 1, starredOnly: false, showJunk: false, subData: null });
  state.readVersion++;
  state.listVersion++;
  state.selected = new Set();
  state.current = null;
  main.innerHTML = `<div class="mail-layout" id="mail-layout">
    <aside class="folder-pane" id="folder-pane"></aside>
    <section class="list-pane" id="list-pane"></section>
    <section class="read-pane" id="read-pane"></section>
    <section class="subs-pane" id="subs-pane" hidden></section>
  </div>`;
  const layoutEl = main.querySelector('#mail-layout');
  layoutEl.addEventListener('click', (e) => {
    if (layoutEl.classList.contains('folder-open') && !e.target.closest('#folder-pane') && !e.target.closest('.m-folders')) {
      layoutEl.classList.remove('folder-open');
    }
  });

  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    if (document.hidden || !document.getElementById('folder-pane')) return;
    try { await loadFolders(); } catch {}
  }, 25000);

  return (async () => {
    await loadFolders();
    if (params === 'subscriptions') {
      await openSubscriptionsView();
      return;
    }
    if (params === 'scheduled') {
      await openScheduledView();
      return;
    }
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
  state.scheduledCount = r.scheduledCount || 0;
  renderFolders();
}

function syncLayoutMode() {
  const layout = document.getElementById('mail-layout');
  const subsPane = document.getElementById('subs-pane');
  if (!layout || !subsPane) return;
  const isSubs = state.viewMode === 'subscriptions';
  layout.classList.toggle('subs-mode', isSubs);
  subsPane.hidden = !isSubs;
}

function renderFolders() {
  const pane = document.getElementById('folder-pane');
  if (!pane) return;
  const sys = state.folders.filter(f => f.type !== 'custom');
  const custom = state.folders.filter(f => f.type === 'custom');
  const item = (f) => `
    <div class="folder-item ${state.viewMode === 'folder' && f.id === state.folderId ? 'active' : ''}" data-fid="${f.id}" data-drop="1" title="${esc(folderName(f))}">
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
      <div class="folder-sep"></div>
      <div class="folder-item ${state.viewMode === 'scheduled' ? 'active' : ''}" id="nav-scheduled" title="${esc(t('folder.scheduled'))}">
        ${icon('schedule')}
        <span class="fname">${t('folder.scheduled')}</span>
        ${state.scheduledCount > 0 ? `<span class="badge badge-blue">${state.scheduledCount}</span>` : ''}
      </div>
      <div class="folder-item ${state.viewMode === 'subscriptions' ? 'active' : ''}" id="nav-subscriptions" title="${esc(t('sub.nav'))}">
        ${icon('subscriptions')}
        <span class="fname">${t('sub.nav')}</span>
      </div>
      ${custom.length ? `<div class="folder-sep"></div>${custom.map(item).join('')}` : ''}
    </div>`;

  pane.querySelector('#nav-scheduled')?.addEventListener('click', () => {
    document.getElementById('mail-layout')?.classList.remove('folder-open');
    openScheduledView();
  });
  pane.querySelector('#nav-subscriptions')?.addEventListener('click', () => {
    document.getElementById('mail-layout')?.classList.remove('folder-open');
    openSubscriptionsView();
  });

  pane.querySelectorAll('.folder-item[data-fid]').forEach(el => {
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
  state.viewMode = 'folder';
  state.folderId = fid;
  state.messages = [];
  state.readVersion++;
  state.showJunk = false;
  state.selected.clear();
  state.search = '';
  state.correspondent = '';
  state.starredOnly = false;
  state.unreadOnly = false;
  state.page = 1;
  state.current = null;
  closeMobileRead();
  syncLayoutMode();
  renderFolders();
  renderList();
  renderRead();
  await loadMessages();
}

async function openScheduledView() {
  state.viewMode = 'scheduled';
  state.messages = [];
  state.readVersion++;
  state.showJunk = false;
  state.selected.clear();
  state.search = '';
  state.correspondent = '';
  state.starredOnly = false;
  state.unreadOnly = false;
  state.page = 1;
  state.current = null;
  closeMobileRead();
  syncLayoutMode();
  renderFolders();
  renderList();
  renderRead();
  await loadMessages();
}

async function openSubscriptionsView() {
  state.viewMode = 'subscriptions';
  state.current = null;
  closeMobileRead();
  syncLayoutMode();
  renderFolders();
  await loadSubscriptions();
}

// ---------- 列表 ----------
async function loadMessages() {
  if (state.viewMode === 'subscriptions') return loadSubscriptions();
  const version = ++state.listVersion;
  try {
    if (state.viewMode === 'scheduled' && !state.search && !state.correspondent) {
      const r = await API.get('/scheduled');
      if (state.listVersion !== version) return;
      state.messages = r.messages || [];
      state.total = r.total || 0;
      state.scheduledCount = state.total;
      state.selected = new Set(state.messages.filter(m => state.selected.has(m.id)).map(m => m.id));
      renderFolders();
      renderList();
      return;
    }
    const q = state.search ? `&q=${encodeURIComponent(state.search)}` : '';
    const corr = state.correspondent ? `&correspondent=${encodeURIComponent(state.correspondent)}` : '';
    const r = await API.get(`/messages?folderId=${state.folderId || ''}&page=${state.page}&pageSize=50${q}${corr}${state.starredOnly ? '&starred=1' : ''}${state.unreadOnly ? '&unread=1' : ''}`);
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
  const isScheduledView = state.viewMode === 'scheduled' && !state.search && !state.correspondent;
  const isDrafts = isScheduledView || (!state.search && !state.correspondent && folder?.type === 'drafts');
  const folded = (state.search || state.correspondent) ? state.messages.filter(m => m.folder_type === 'junk') : [];
  const normal = folded.length ? state.messages.filter(m => m.folder_type !== 'junk') : state.messages;
  const visible = state.showJunk ? state.messages : normal;
  const allSel = visible.length > 0 && visible.every(m => state.selected.has(m.id));
  const junkAction = (state.search || state.correspondent || isScheduledView) ? '' : reportButton(folder?.type, true);

  const hasSel = state.selected.size > 0;
  pane.innerHTML = `
    <div class="list-toolbar">
      <div class="row">
        <button class="btn btn-icon btn-ghost m-folders" id="m-folders" title="${t('mail.folders')}">${icon('folder')}</button>
        <button class="btn btn-primary" id="compose-btn" style="flex-shrink:0" title="${t('mail.compose')}">${icon('plus')} ${t('mail.compose')}</button>
        <div class="search-box">${icon('search')}<input class="input" id="search-input" placeholder="${t('mail.search')}" value="${esc(state.search)}"></div>
        <button class="btn btn-icon btn-ghost" id="refresh" title="${t('admin.refresh')}">${icon('refresh')}</button>
      </div>
      <div class="batch-bar ${hasSel ? 'has-selection' : ''}">
        <button class="btn btn-sm" id="sel-all">${allSel ? t('mail.select_all') + ' ✓' : t('mail.select_all')}</button>
        ${!hasSel ? `
          ${isScheduledView ? '' : `<button class="btn btn-sm ${state.starredOnly ? 'btn-primary' : ''}" id="f-star" title="${t('mail.star_filter')}">${icon('star')} <span>${t('mail.star_filter')}</span></button>`}
          ${isDrafts ? '' : `<button class="btn btn-sm ai-action" id="f-digest" title="${t('ai.digest_hint')}">${icon('sparkles')} ${t('ai.digest_btn')}</button>`}
        ` : `
          <span id="sel-count" class="sel-pill">${t('mail.selected', { n: state.selected.size })}</span>
          ${batchBtns(isDrafts)}${junkAction}
          ${isDrafts ? '' : `<button class="btn btn-sm ai-action" id="f-digest" title="${t('ai.digest_hint')}">${icon('sparkles')} ${t('ai.digest_btn')}</button>`}
        `}
      </div>
    </div>
    ${isScheduledView ? `<div class="corr-banner"><span>${icon('schedule')} <b>${t('folder.scheduled')}</b> · ${t('sched.list_hint')}</span></div>` : ''}
    ${state.correspondent ? `<div class="corr-banner"><span>${t('mail.corr_banner', { addr: `<b>${esc(state.correspondent)}</b>` })}</span><button class="btn btn-sm btn-ghost" id="corr-clear">${t('mail.corr_clear')}</button></div>` : ''}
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
    state.correspondent = '';
    state.page = 1;
    state.showJunk = false;
    state.selected.clear();
    loadMessages();
  };
  pane.querySelector('#corr-clear')?.addEventListener('click', () => {
    state.correspondent = '';
    state.page = 1;
    loadMessages();
  });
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
  pane.querySelector('#f-star')?.addEventListener('click', () => { state.starredOnly = !state.starredOnly; state.page = 1; loadMessages(); });
  pane.querySelector('#f-digest')?.addEventListener('click', () => {
    openInboxDigestModal({
      folderId: state.folderId,
      selectedIds: [...state.selected],
      onOpenMessage: (id) => openMessage(id),
    });
  });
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
      renderList();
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
      ? `<button class="btn btn-sm btn-danger" data-batch="delete_forever">${icon('trash')} ${t('mail.delete')}</button>`
      : `<button class="btn btn-sm" data-batch="star">${icon('star')} ${t('mail.star')}</button>
         <button class="btn btn-sm btn-danger" data-batch="trash">${icon('trash')} ${t('mail.delete')}</button>`}`;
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
  const isDraft = !!m.is_draft;
  const isScheduled = isDraft && !!m.scheduled_at;
  const junk = (m.folder_type || folder?.type) === 'junk';
  const subject = m.subject || t('mail.no_subject');
  const titleLine = isScheduled
    ? `${t('mail.receiver')}: ${m.to_addrs || '-'}`
    : isDraft
      ? `${t('folder.draft_prefix')}${subject}`
      : displayNameOf(m);
  return `
    <div class="msg-item ${m.is_read ? '' : 'unread'} ${m.is_pinned ? 'pinned' : ''} ${state.selected.has(m.id) ? 'selected' : ''}" data-id="${m.id}">
      <input type="checkbox" data-check="${m.id}" ${state.selected.has(m.id) ? 'checked' : ''} style="margin-top:4px;accent-color:var(--primary)">
      <div class="m-flags">
        <button class="star ${m.is_starred ? '' : 'off'}" data-star="${m.id}" title="${t('mail.star')}">${icon('star')}</button>
        ${m.is_pinned ? `<span class="pin-badge" title="${t('mail.pinned')}">${icon('pin')}</span>` : ''}
        ${m.has_attachments ? `<span class="atch" title="${t('compose.attach')}">${icon('paperclip')}</span>` : ''}
        ${(isScheduled && m.send_status !== 'failed') || m.send_status === 'queued' ? `<span class="atch" style="color:var(--primary)" title="${t('compose.schedule')}">${icon('clock')}</span>` : ''}
        ${m.send_status === 'failed' ? `<span class="atch" style="color:var(--danger)" title="${esc(m.send_error || t('mail.sched_failed'))}">${icon('alert')}</span>` : ''}
      </div>
      ${avatarHtml(isScheduled ? '⏰' : isDraft ? t('mail.draft_label').slice(0, 1) : displayNameOf(m), 'avatar-sm')}
      <div class="m-main">
        <div class="m-top">
          <span class="m-from">${esc(titleLine)}</span>
          <span class="m-date">${fmtDate(m.scheduled_at || m.delivered_at)}</span>
        </div>
        <div class="m-subject">${esc(subject)}</div>
        ${isScheduled ? `<div class="m-sched-tag ${m.send_status === 'failed' ? 'failed' : ''}">${m.send_status === 'failed'
          ? `${icon('alert')} ${t('mail.sched_failed')}`
          : `${icon('clock')} ${esc(fmtFull(m.scheduled_at).slice(5, 16))} · ${esc(fmtCountdown(m.scheduled_at))}`}</div>`
          : (junk ? '' : `<div class="m-snip">${esc(m.snippet || '')}</div>`)}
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

let activeMoreMenu = null;
function closeMoreMenu() {
  if (activeMoreMenu) {
    activeMoreMenu.cleanup();
    activeMoreMenu = null;
  }
}

function printableMailHtml(m) {
  const body = m.body_html
    ? sanitizeHtml(m.body_html, { attachments: m.attachments, junk: false })
    : `<pre style="white-space:pre-wrap;font-family:inherit">${esc(m.body_text || '')}</pre>`;
  const files = (m.attachments || []).filter(a => !a.is_inline);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(m.subject || t('mail.no_subject'))}</title>
    <style>
      body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;color:#111827;margin:28px;line-height:1.65;font-size:14px}
      h1{font-size:20px;margin:0 0 14px;border-bottom:1px solid #e5e7eb;padding-bottom:10px}
      .meta{font-size:12.5px;color:#4b5563;margin-bottom:18px;line-height:1.8}
      .meta b{color:#111827}
      .content img{max-width:100%;height:auto}
      .atts{margin-top:20px;padding-top:12px;border-top:1px solid #e5e7eb;font-size:12.5px;color:#4b5563}
      @media print{body{margin:12mm}}
    </style></head><body>
    <h1>${esc(m.subject || t('mail.no_subject'))}</h1>
    <div class="meta">
      <div><b>${t('compose.fwd_from')}:</b> ${esc(displayNameOf(m))} &lt;${esc(m.from_addr)}&gt;</div>
      <div><b>${t('mail.receiver')}:</b> ${esc(m.to_addrs || '-')}</div>
      ${m.cc_addrs ? `<div><b>${t('mail.cc')}:</b> ${esc(m.cc_addrs)}</div>` : ''}
      <div><b>${t('compose.fwd_date')}:</b> ${esc(fmtFull(m.scheduled_at || m.delivered_at))}</div>
    </div>
    <div class="content">${body}</div>
    ${files.length ? `<div class="atts"><b>${t('compose.attach')} (${files.length}):</b> ${files.map(a => `${esc(a.filename)} (${fmtBytes(a.size)})`).join(' · ')}</div>` : ''}
  </body></html>`;
}

function printMessage(m) {
  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument || iframe.contentWindow.document;
  doc.open();
  doc.write(printableMailHtml(m));
  doc.close();
  setTimeout(() => {
    try { iframe.contentWindow.focus(); iframe.contentWindow.print(); }
    catch {}
    setTimeout(() => iframe.remove(), 1500);
  }, 150);
}

function openInNewWindow(m) {
  const win = window.open('', '_blank', 'noopener,noreferrer');
  if (!win) return toast('请允许浏览器弹出窗口', 'err');
  win.document.open();
  win.document.write(printableMailHtml(m));
  win.document.close();
}

async function viewRawSource(m) {
  try {
    const r = await API.get(`/messages/${m.id}/raw`);
    const dlg = modal({
      title: `${t('mail.source_title')} — ${r.filename}`,
      wide: true,
      body: `
        ${r.truncated ? `<p class="field-hint" style="margin-bottom:10px;color:var(--warning)">${t('mail.source_truncated')}</p>` : ''}
        <pre style="background:var(--ink);color:#d7e2ff;padding:14px 16px;border-radius:9px;max-height:62vh;overflow:auto;font-size:12px;line-height:1.65;white-space:pre-wrap;word-break:break-all">${esc(r.raw)}</pre>`,
      footer: `
        <a class="btn" href="/api/messages/${m.id}/eml">${icon('download')} ${t('mail.export_eml')}</a>
        <button class="btn" id="raw-copy" type="button">${icon('copy')} ${t('dom.copy_all')}</button>
        <button class="btn btn-primary" data-close>${t('dom.close')}</button>`,
    });
    dlg.el.querySelector('#raw-copy').addEventListener('click', async () => {
      try { await copyText(r.raw); toast(t('dom.copied'), 'ok'); }
      catch { toast(t('dom.copy_fail'), 'err'); }
    });
  } catch (e) { toast(e.message, 'err'); }
}

async function forwardAsAttachment(m) {
  try {
    const res = await fetch(`/api/messages/${m.id}/eml`, {
      headers: API.token ? { Authorization: `Bearer ${API.token}` } : {},
    });
    if (!res.ok) throw new Error('导出邮件失败');
    const blob = await res.blob();
    const safeName = (String(m.subject || `message-${m.id}`).replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 70) || `message-${m.id}`) + '.eml';
    const file = new File([blob], safeName, { type: 'message/rfc822' });
    openCompose({ mode: 'forward_attach', msg: m, initialFiles: [file] });
  } catch (e) { toast(e.message, 'err'); }
}

function addToCalendarModal(m, preset = null) {
  const pad = n => String(n).padStart(2, '0');
  const toLocalInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const start = new Date();
  start.setMinutes(0, 0, 0);
  start.setHours(start.getHours() + 1);
  const end = new Date(start.getTime() + 3600_000);
  const initTitle = preset?.title || m.subject || t('mail.no_subject');
  const initStart = preset?.start && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(preset.start) ? preset.start.slice(0, 16) : toLocalInput(start);
  const initEnd = preset?.end && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(preset.end) ? preset.end.slice(0, 16) : toLocalInput(end);
  const initLoc = preset?.location || '';
  const initNote = preset?.note || `${t('compose.fwd_from')}: ${displayNameOf(m)} <${m.from_addr}>\n${m.snippet || ''}`;
  const dlg = modal({
    title: t('mail.add_calendar'),
    body: `
      <div class="field"><label>${t('mail.cal_title')}</label><input class="input" id="cal-title" value="${esc(initTitle)}"></div>
      <div class="form-row">
        <div class="field"><label>${t('mail.cal_start')}</label><input class="input" type="datetime-local" id="cal-start" value="${esc(initStart)}"></div>
        <div class="field"><label>${t('mail.cal_end')}</label><input class="input" type="datetime-local" id="cal-end" value="${esc(initEnd)}"></div>
      </div>
      <div class="field"><label>${t('mail.cal_location')}</label><input class="input" id="cal-loc" value="${esc(initLoc)}" placeholder=""></div>
      <div class="field"><label>${t('mail.cal_note')}</label><textarea class="input" id="cal-note" style="min-height:90px">${esc(initNote)}</textarea></div>`,
    footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="cal-go">${icon('calendar')} ${t('mail.cal_export')}</button>`,
  });
  dlg.el.querySelector('#cal-go').addEventListener('click', () => {
    const title = dlg.el.querySelector('#cal-title').value.trim() || t('mail.no_subject');
    const sDate = new Date(dlg.el.querySelector('#cal-start').value);
    const eDate = new Date(dlg.el.querySelector('#cal-end').value);
    if (isNaN(sDate.getTime()) || isNaN(eDate.getTime()) || eDate <= sDate) return toast(t('compose.sched_invalid'), 'err');
    const fmtUtc = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const icsEsc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
    const loc = dlg.el.querySelector('#cal-loc').value.trim();
    const note = dlg.el.querySelector('#cal-note').value.trim();
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//OpenMail//Webmail Calendar//EN',
      'BEGIN:VEVENT',
      `UID:openmail-${m.id}-${Date.now()}@openmail`,
      `DTSTAMP:${fmtUtc(new Date())}`,
      `DTSTART:${fmtUtc(sDate)}`,
      `DTEND:${fmtUtc(eDate)}`,
      `SUMMARY:${icsEsc(title)}`,
      loc ? `LOCATION:${icsEsc(loc)}` : null,
      note ? `DESCRIPTION:${icsEsc(note)}` : null,
      'END:VEVENT',
      'END:VCALENDAR',
    ].filter(Boolean).join('\r\n') + '\r\n';
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'event'}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    dlg.close();
    toast(t('mail.cal_done'), 'ok');
  });
}

function openMoreMenu(anchor, m) {
  closeMoreMenu();
  const senderLabel = displayNameOf(m);
  const folder = state.folders.find(f => f.id === m.folder_id);
  const isJunkFolder = folder?.type === 'junk';
  const menu = document.createElement('div');
  menu.className = 'more-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `
    <button type="button" class="m-menu-only" data-act="replyall">${icon('reply')}<span>${t('mail.replyall')}</span></button>
    <button type="button" class="m-menu-only" data-act="forward">${icon('forward')}<span>${t('mail.forward')}</span></button>
    <button type="button" class="m-menu-only" data-act="archive">${icon('archive')}<span>${t('mail.archive')}</span></button>
    <button type="button" class="m-menu-only" data-act="${isJunkFolder ? 'not_junk' : 'junk'}">${icon(isJunkFolder ? 'inbox' : 'junk')}<span>${t(isJunkFolder ? 'mail.not_junk' : 'mail.junk')}</span></button>
    <div class="more-sep m-menu-only"></div>
    <button type="button" data-act="fwd_attach">${icon('paperclip')}<span>${t('mail.forward_attach')}</span></button>
    <div class="more-sep"></div>
    <button type="button" class="danger" data-act="delete">${icon('trash')}<span>${t('mail.delete')}</span></button>
    <div class="more-sep"></div>
    <button type="button" data-act="unread">${icon('mail')}<span>${t('mail.mark_unread')}</span></button>
    <button type="button" data-act="pin">${icon('pin')}<span>${m.is_pinned ? t('mail.unpin') : t('mail.pin')}</span></button>
    <div class="more-sep"></div>
    <button type="button" data-act="block">${icon('ban')}<span>${t('mail.block_sender')}</span></button>
    <button type="button" data-act="report">${icon('flag')}<span>${t('mail.report_abuse')}</span></button>
    ${m.from_addr ? `<div class="more-sep"></div>
      <button type="button" data-act="corr">${icon('search')}<span>${esc(t('mail.correspondence', { name: senderLabel.slice(0, 18) }))}</span></button>` : ''}
    <div class="more-sep"></div>
    <button type="button" data-act="calendar">${icon('calendar')}<span>${t('mail.add_calendar')}</span></button>
    <button type="button" data-act="eml">${icon('download')}<span>${t('mail.export_eml')}</span></button>
    <button type="button" data-act="raw">${icon('code')}<span>${t('mail.view_source')}</span></button>
    <button type="button" data-act="newwin">${icon('external')}<span>${t('mail.open_window')}</span></button>
    <button type="button" data-act="print">${icon('printer')}<span>${t('mail.print')}</span></button>`;
  document.body.appendChild(menu);

  const rect = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth || 240;
  const mh = menu.offsetHeight || 360;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, rect.right - mw));
  const top = rect.bottom + mh + 8 > window.innerHeight ? Math.max(8, rect.top - mh - 6) : rect.bottom + 6;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  const onOutside = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) closeMoreMenu(); };
  const onKey = (e) => { if (e.key === 'Escape') closeMoreMenu(); };
  setTimeout(() => {
    document.addEventListener('click', onOutside);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', closeMoreMenu);
  }, 0);
  const cleanup = () => {
    menu.remove();
    document.removeEventListener('click', onOutside);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', closeMoreMenu);
  };
  activeMoreMenu = { menu, cleanup };

  menu.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    closeMoreMenu();
    if (act === 'replyall') return openCompose({ mode: 'replyall', msg: m });
    if (act === 'forward') return openCompose({ mode: 'forward', msg: m });
    if (act === 'archive') {
      const arc = state.folders.find(f => f.type === 'archive');
      await API.post('/messages/batch', { ids: [m.id], action: 'move', folderId: arc.id });
      state.current = null; closeMobileRead();
      toast(t('toast.archived'), 'ok');
      renderRead(); loadMessages(); loadFolders();
      return;
    }
    if (act === 'junk' || act === 'not_junk') return report([m.id], act);
    if (act === 'newwin') return openInNewWindow(m);
    if (act === 'fwd_attach') return forwardAsAttachment(m);
    if (act === 'delete') {
      await API.post('/messages/batch', { ids: [m.id], action: 'trash' });
      state.current = null;
      toast(t('toast.trashed'), 'ok');
      renderRead(); loadMessages(); loadFolders();
      return;
    }
    if (act === 'unread') {
      await API.post(`/messages/${m.id}/read`, { read: false });
      state.current = null;
      renderRead(); loadMessages(); loadFolders();
      return;
    }
    if (act === 'pin') {
      const next = !m.is_pinned;
      await API.post(`/messages/${m.id}/flags`, { is_pinned: next });
      m.is_pinned = next ? 1 : 0;
      toast(t(next ? 'mail.pinned' : 'mail.unpinned'), 'ok');
      renderRead(); loadMessages();
      return;
    }
    if (act === 'block') {
      try {
        const res = await API.post(`/messages/${m.id}/block`);
        state.current = null;
        closeMobileRead();
        toast(t('mail.blocked_ok', { addr: res.blocked }), 'ok');
        renderRead(); await Promise.all([loadFolders(), loadMessages()]);
      } catch (err) { toast(err.message, 'err'); }
      return;
    }
    if (act === 'report') {
      try {
        await API.post(`/messages/${m.id}/report`);
        state.current = null;
        closeMobileRead();
        toast(t('mail.reported_ok'), 'ok');
        renderRead(); await Promise.all([loadFolders(), loadMessages()]);
      } catch (err) { toast(err.message, 'err'); }
      return;
    }
    if (act === 'corr') {
      state.search = '';
      state.correspondent = m.from_addr;
      state.page = 1;
      await loadMessages();
      return;
    }
    if (act === 'calendar') return addToCalendarModal(m);
    if (act === 'eml') { window.open(`/api/messages/${m.id}/eml`); return; }
    if (act === 'raw') return viewRawSource(m);
    if (act === 'print') return printMessage(m);
  });
}

function renderRead() {
  closeMoreMenu();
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
  const reasonDetail = (m.spam_reason || '').includes(':') ? m.spam_reason.slice(m.spam_reason.indexOf(':') + 1).trim() : '';
  let aiSpam = null;
  try { aiSpam = m.ai_spam_info ? JSON.parse(m.ai_spam_info) : null; } catch {}
  const whyBase = reason ? t('mail.reason_' + reason) : t('folder.junk');
  const why = reason === 'ai' && (aiSpam?.reason || reasonDetail)
    ? `${whyBase}（${aiSpam?.reason || reasonDetail}）`
    : whyBase;
  const aiPhishingBanner = !junk && !isDraft && aiSpam && aiSpam.verdict === 'phishing';
  const scheduled = m.is_draft && !!m.scheduled_at;
  const idx = state.messages.findIndex(x => x.id === m.id);
  const prevMsg = idx > 0 ? state.messages[idx - 1] : null;
  const nextMsg = idx >= 0 && idx < state.messages.length - 1 ? state.messages[idx + 1] : null;
  const canUnsub = !isDraft && m.from_addr && (m.is_subscription || m.unsubscribe?.httpUrl || m.unsubscribe?.mailto);

  pane.innerHTML = `
    <div class="read-toolbar">
      <button class="btn btn-sm btn-icon m-back" id="a-back" title="${t('mail.pick')}">${icon('arrowleft')}</button>
      ${isDraft ? `
        <button class="btn btn-primary btn-sm" id="a-edit">${icon('draft')} ${t('compose.title_draft')}</button>
        ${scheduled ? `
          <button class="btn btn-sm" id="a-resched">${icon('schedule')} ${t('sched.change_time')}</button>
          <button class="btn btn-sm" id="a-sendnow">${icon('send')} ${t('sched.send_now')}</button>
          <button class="btn btn-sm btn-ghost" id="a-cancel-sched">${t('sched.cancel')}</button>
        ` : ''}
        <button class="btn btn-sm btn-ghost" id="a-del-draft" title="${t('compose.discard')}">${icon('trash')}</button>
      ` : `
        <button class="btn btn-sm" id="a-reply">${icon('reply')} ${t('mail.reply')}</button>
        <button class="btn btn-sm rt-desk-btn" id="a-replyall">${t('mail.replyall')}</button>
        <button class="btn btn-sm rt-desk-btn" id="a-forward">${icon('forward')} ${t('mail.forward')}</button>
        <div class="sep rt-desk-btn" style="width:1px;height:18px;background:var(--border)"></div>
        <span class="rt-desk-btn">${reportButton(folder?.type)}</span>
        <button class="btn btn-sm btn-icon" id="a-star" title="${t('mail.star')}">${icon('star')}</button>
        <button class="btn btn-sm btn-icon rt-desk-btn" id="a-unread" title="${t('mail.mark_unread')}">${icon('check')}</button>
        <button class="btn btn-sm btn-icon rt-desk-btn" id="a-archive" title="${t('mail.archive')}">${icon('archive')}</button>
        <button class="btn btn-sm btn-icon" id="a-trash" title="${t('mail.delete')}">${icon('trash')}</button>
        <div class="rt-right">
          <button class="btn btn-sm btn-icon btn-ghost rt-wide-btn" id="a-newwin" title="${t('mail.open_window')}">${icon('external')}</button>
          <button class="btn btn-sm btn-icon btn-ghost rt-wide-btn" id="a-print" title="${t('mail.print')}">${icon('printer')}</button>
          <button class="btn btn-sm btn-icon btn-ghost rt-wide-btn" id="a-raw" title="${t('mail.view_source')}">${icon('code')}</button>
          <button class="btn btn-sm" id="a-more" aria-haspopup="menu">${icon('more')} <span class="rt-more-lbl">${t('mail.more_actions')}</span></button>
          <div class="sep rt-desk-btn" style="width:1px;height:16px;background:var(--border);margin:0 2px"></div>
          <button class="btn btn-sm btn-ghost btn-icon read-nav-btn" id="a-prev" ${prevMsg ? '' : 'disabled'} title="${t('mail.prev_msg')}">${icon('chevronUp')}</button>
          <button class="btn btn-sm btn-ghost btn-icon read-nav-btn" id="a-next" ${nextMsg ? '' : 'disabled'} title="${t('mail.next_msg')}">${icon('chevronDown')}</button>
        </div>
      `}
    </div>
    <div class="read-body">
      ${scheduled ? `<div class="sched-read-banner ${m.send_status === 'failed' ? 'failed' : ''}">
        <div>
          ${m.send_status === 'failed'
            ? `${icon('alert')} <b>${t('mail.sched_failed')}</b> — ${esc(m.send_error || '')}`
            : `${icon('schedule')} <b>${esc(t('mail.scheduled', { time: fmtFull(m.scheduled_at) }))}</b> · <span>${esc(fmtCountdown(m.scheduled_at))}</span>`}
        </div>
      </div>` : ''}
      <div class="read-head">
        <h2>${esc(m.subject || t('mail.no_subject'))}</h2>
        <div class="rh-top">
          ${avatarHtml(isDraft ? t('mail.draft_label').slice(0, 1) : displayNameOf(m))}
          <div class="rh-meta">
            <div class="rh-line">
              <b>${isDraft ? t('mail.draft_label') : esc(displayNameOf(m))}</b>
              ${isDraft ? '' : `&lt;${esc(m.from_addr)}&gt;`}
              ${canUnsub ? (m.unsubscribed
                ? `<span class="badge" style="margin-inline-start:6px">${t('sub.unsubscribed_badge')}</span>`
                : `<button type="button" class="unsub-inline-btn" id="a-unsub">${t('sub.unsubscribe')}</button>`) : ''}
            </div>
            <div class="rh-line">${t('mail.receiver')}: ${esc(m.to_addrs || '-')}${m.cc_addrs ? ' · ' + t('mail.cc') + ': ' + esc(m.cc_addrs) : ''}</div>
            <div class="rh-line">${fmtFull(m.scheduled_at || m.delivered_at)}${m.size ? ' · ' + fmtBytes(m.size) : ''}</div>
          </div>
        </div>
      </div>
      ${!isDraft && m.auth_results ? `<div class="auth-line">${esc(authLabel(m.auth_results))}</div>` : ''}
      ${aiPhishingBanner ? `<div class="junk-warn">${icon('shield')}<span>${esc(t('mail.ai_phish_warn', { reason: aiSpam.reason || '' }))}</span></div>` : ''}
      ${junk ? `<div class="junk-warn">${icon('alert')}<span>${esc(why)} · ${t('mail.junk_warn', { score: Number(m.spam_score).toFixed(1) })}</span></div>
        <button class="btn btn-sm" id="expand-junk" aria-expanded="false">${t('mail.expand')}</button>` : ''}
      <div id="mail-details" ${junk ? 'hidden' : ''}></div>
    </div>`;

  const details = pane.querySelector('#mail-details');
  const showDetails = () => {
    details.hidden = false;
    if (details.childElementCount) return;
    details.innerHTML = (isDraft ? '' : aiBar()) + messageContent(m, junk);
    if (!isDraft) bindReadAI(details, m, {
      onReply: generated => openCompose({ mode: 'reply', msg: m, generated }),
      onCalendar: ev => addToCalendarModal(m, ev),
    });
  };
  if (!junk) showDetails();
  pane.querySelector('#a-unsub')?.addEventListener('click', () => {
    openUnsubscribeModal({
      senderAddr: m.from_addr,
      senderName: displayNameOf(m),
      totalCount: 0,
      unsubscribe: m.unsubscribe || { httpUrl: '', mailto: '', oneClick: false, source: 'none' },
    }, () => {
      m.unsubscribed = true;
      renderRead();
    });
  });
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
    pane.querySelector('#a-newwin')?.addEventListener('click', () => openInNewWindow(m));
    pane.querySelector('#a-print')?.addEventListener('click', () => printMessage(m));
    pane.querySelector('#a-raw')?.addEventListener('click', () => viewRawSource(m));
    pane.querySelector('#a-more')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (activeMoreMenu) closeMoreMenu();
      else openMoreMenu(e.currentTarget, m);
    });
    pane.querySelector('#a-prev')?.addEventListener('click', () => { if (prevMsg) openMessage(prevMsg.id); });
    pane.querySelector('#a-next')?.addEventListener('click', () => { if (nextMsg) openMessage(nextMsg.id); });
  }
  const edit = pane.querySelector('#a-edit');
  if (edit) {
    edit.addEventListener('click', () => openCompose({ mode: 'draft', msg: m }));
  }
  pane.querySelector('#a-resched')?.addEventListener('click', () => {
    openSchedulePicker({
      initialTs: m.scheduled_at,
      title: t('sched.change_time'),
      onPick: async (ts) => {
        try {
          await API.patch(`/scheduled/${m.id}`, { scheduledAt: ts });
          m.scheduled_at = ts;
          m.send_status = '';
          m.send_error = '';
          toast(t('sched.updated'), 'ok');
          renderRead();
          await Promise.all([loadFolders(), loadMessages()]);
        } catch (e) { toast(e.message, 'err'); }
      },
    });
  });
  pane.querySelector('#a-sendnow')?.addEventListener('click', async () => {
    if (!confirm(t('sched.send_now_confirm'))) return;
    try {
      const r = await API.post(`/scheduled/${m.id}/send-now`);
      state.current = null;
      closeMobileRead();
      toast(r.external?.length ? t('compose.sent_queued') : t('compose.sent'), 'ok');
      renderRead();
      await Promise.all([loadFolders(), loadMessages()]);
    } catch (e) { toast(e.message, 'err'); }
  });
  pane.querySelector('#a-cancel-sched')?.addEventListener('click', async () => {
    try {
      await API.patch(`/scheduled/${m.id}`, { cancel: true });
      toast(t('sched.cancelled'), 'ok');
      if (state.viewMode === 'scheduled') { state.current = null; closeMobileRead(); }
      else { m.scheduled_at = null; m.send_status = ''; m.send_error = ''; }
      renderRead();
      await Promise.all([loadFolders(), loadMessages()]);
    } catch (e) { toast(e.message, 'err'); }
  });
  pane.querySelector('#a-del-draft')?.addEventListener('click', async () => {
    if (!confirm(t('compose.discard_confirm'))) return;
    await API.del('/drafts/' + m.id);
    state.current = null;
    closeMobileRead();
    toast(t('contacts.deleted'), 'ok');
    renderRead();
    await Promise.all([loadFolders(), loadMessages()]);
  });
  pane.querySelector('#a-back').addEventListener('click', () => {
    closeMobileRead();
    state.current = null;
    renderRead();
  });
}

// ---------- Gmail 风格邮箱订阅管理 ----------
function recentCountLabel(item) {
  const n = Number(item.recentCount || 0);
  const total = Number(item.totalCount || 0);
  if (total === 0) return t('sub.count_none');
  if (n > 20) return t('sub.count_over20', { n });
  if (n >= 10) return t('sub.count_10_20', { n });
  if (n > 0) return t('sub.count_under10', { n });
  return t('sub.count_older', { n: total });
}

async function loadSubscriptions() {
  const pane = document.getElementById('subs-pane');
  if (!pane) return;
  pane.innerHTML = `<div class="subs-wrap"><div class="spinner"></div></div>`;
  try {
    const qs = new URLSearchParams({
      filter: state.subFilter,
      sort: state.subSort,
      q: state.subSearch,
    });
    state.subData = await API.get('/subscriptions?' + qs);
    renderSubscriptions();
  } catch (e) {
    pane.innerHTML = `<div class="empty-state">${icon('alert')}<div>${esc(e.message)}</div></div>`;
  }
}

function renderSubscriptions() {
  const pane = document.getElementById('subs-pane');
  if (!pane || !state.subData) return;
  const d = state.subData;
  const list = d.subscriptions || [];
  pane.innerHTML = `
    <div class="subs-wrap">
      <div class="subs-head">
        <div class="subs-title-row">
          <button class="btn btn-icon btn-ghost m-folders" id="sub-m-folders" title="${t('mail.folders')}">${icon('folder')}</button>
          <div>
            <h2>${t('sub.title')}</h2>
            <p class="subs-hint">${t('sub.hint')}</p>
          </div>
          <button class="btn btn-icon btn-ghost" id="sub-refresh" title="${t('admin.refresh')}" style="margin-left:auto">${icon('refresh')}</button>
        </div>
        <div class="subs-controls">
          <div class="subs-tabs">
            <button type="button" class="subs-tab ${state.subFilter === 'active' ? 'active' : ''}" data-sf="active">${t('sub.tab_active')} <span>${d.activeCount}</span></button>
            <button type="button" class="subs-tab ${state.subFilter === 'unsubscribed' ? 'active' : ''}" data-sf="unsubscribed">${t('sub.tab_unsub')} <span>${d.unsubscribedCount}</span></button>
            <button type="button" class="subs-tab ${state.subFilter === 'all' ? 'active' : ''}" data-sf="all">${t('sub.tab_all')} <span>${d.totalCount}</span></button>
          </div>
          <div class="subs-filters">
            <div class="search-box">${icon('search')}<input class="input" id="sub-search" placeholder="${t('sub.search_ph')}" value="${esc(state.subSearch)}"></div>
            <select class="input subs-sort" id="sub-sort">
              <option value="count" ${state.subSort === 'count' ? 'selected' : ''}>${t('sub.sort_count')}</option>
              <option value="latest" ${state.subSort === 'latest' ? 'selected' : ''}>${t('sub.sort_latest')}</option>
              <option value="name" ${state.subSort === 'name' ? 'selected' : ''}>${t('sub.sort_name')}</option>
            </select>
          </div>
        </div>
      </div>

      <div class="subs-list">
        ${list.length ? list.map(item => `
          <div class="sub-row ${item.unsubscribed ? 'is-unsub' : ''}" data-sub-addr="${esc(item.senderAddr)}">
            <div class="sub-sender">
              ${avatarHtml(item.senderName, 'avatar-sm')}
              <span class="sub-name" title="${esc(item.senderName)}">${esc(item.senderName)}</span>
            </div>
            <div class="sub-addr" title="${esc(item.senderAddr)}">${esc(item.senderAddr)}</div>
            <div class="sub-freq" title="${esc(t('sub.count_tooltip', { total: item.totalCount, recent: item.recentCount }))}">
              ${esc(recentCountLabel(item))}
            </div>
            <div class="sub-actions">
              ${item.unsubscribed ? `
                <span class="badge">${t('sub.unsubscribed_badge')}</span>
                <button type="button" class="btn btn-sm btn-ghost" data-resub="${esc(item.senderAddr)}">${t('sub.resubscribe')}</button>
                ${item.totalCount > 0 ? `<button type="button" class="btn btn-sm btn-ghost" data-purge="${esc(item.senderAddr)}" title="${t('sub.purge')}">${icon('trash')}</button>` : ''}
              ` : `
                <button type="button" class="btn btn-sm btn-ghost sub-unsub-btn" data-unsub="${esc(item.senderAddr)}">${t('sub.unsubscribe')}</button>
              `}
            </div>
          </div>`).join('') : `
          <div class="empty-state">
            ${icon('subscriptions')}
            <div>${t('sub.empty')}</div>
            <div style="font-size:12px">${t('sub.empty_hint')}</div>
          </div>`}
      </div>
    </div>`;

  pane.querySelector('#sub-m-folders')?.addEventListener('click', () => document.getElementById('mail-layout')?.classList.toggle('folder-open'));
  pane.querySelector('#sub-refresh')?.addEventListener('click', () => loadSubscriptions());
  pane.querySelectorAll('[data-sf]').forEach(btn => btn.addEventListener('click', () => {
    state.subFilter = btn.dataset.sf;
    loadSubscriptions();
  }));
  pane.querySelector('#sub-sort')?.addEventListener('change', (e) => {
    state.subSort = e.target.value;
    loadSubscriptions();
  });
  let subDeb;
  pane.querySelector('#sub-search')?.addEventListener('input', (e) => {
    clearTimeout(subDeb);
    subDeb = setTimeout(() => { state.subSearch = e.target.value.trim(); loadSubscriptions(); }, 250);
  });

  pane.querySelectorAll('.sub-row').forEach(row => {
    row.addEventListener('click', async (e) => {
      if (e.target.closest('button')) return;
      const addr = row.dataset.subAddr;
      state.viewMode = 'folder';
      state.search = '';
      state.correspondent = addr;
      state.page = 1;
      syncLayoutMode();
      renderFolders();
      await loadMessages();
    });
  });

  pane.querySelectorAll('[data-unsub]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = list.find(x => x.senderAddr === btn.dataset.unsub);
      if (item) openUnsubscribeModal(item, () => loadSubscriptions());
    });
  });

  pane.querySelectorAll('[data-resub]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await API.post('/subscriptions/resubscribe', { senderAddr: btn.dataset.resub });
        toast(t('sub.resub_ok'), 'ok');
        loadSubscriptions();
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  pane.querySelectorAll('[data-purge]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const addr = btn.dataset.purge;
      if (!confirm(t('sub.purge_confirm', { addr }))) return;
      try {
        const r = await API.post('/subscriptions/purge', { senderAddr: addr });
        toast(t('sub.purge_ok', { n: r.moved }), 'ok');
        loadFolders();
        loadSubscriptions();
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}

function openUnsubscribeModal(item, onDone) {
  const u = item.unsubscribe || {};
  const methodDesc = u.oneClick
    ? t('sub.method_oneclick')
    : u.mailto
      ? t('sub.method_mailto')
      : u.httpUrl
        ? t('sub.method_http')
        : t('sub.method_local');

  const m = modal({
    title: t('sub.modal_title', { name: item.senderName }),
    body: `
      <div class="unsub-sender-box">
        ${avatarHtml(item.senderName)}
        <div>
          <div style="font-weight:700">${esc(item.senderName)}</div>
          <div style="font-size:12.5px;color:var(--text-2)">${esc(item.senderAddr)}</div>
        </div>
      </div>
      <p style="font-size:13px;color:var(--text-2);margin:12px 0">${esc(methodDesc)}</p>
      <label class="unsub-opt">
        <input type="checkbox" id="u-block" checked>
        <span>${t('sub.opt_block_future')}</span>
      </label>
      <div class="field" id="u-action-wrap" style="margin:8px 0 12px 24px">
        <select class="input" id="u-action">
          <option value="trash">${t('sub.act_trash')}</option>
          <option value="archive">${t('sub.act_archive')}</option>
          <option value="junk">${t('sub.act_junk')}</option>
        </select>
      </div>
      ${item.totalCount > 0 ? `
        <label class="unsub-opt">
          <input type="checkbox" id="u-del-old">
          <span>${t('sub.opt_delete_old', { n: item.totalCount })}</span>
        </label>` : ''}
      ${u.httpUrl && !u.oneClick ? `
        <div class="field-hint" style="margin-top:12px">
          <a class="unsub-link" href="${esc(u.httpUrl)}" target="_blank" rel="noopener noreferrer">${icon('external')} <span>${t('sub.open_link')}</span></a>
        </div>` : ''}`,
    footer: `<button class="btn" data-close>${t('contacts.cancel')}</button><button class="btn btn-primary" id="u-go">${t('sub.confirm')}</button>`,
  });

  const blockChk = m.el.querySelector('#u-block');
  const actWrap = m.el.querySelector('#u-action-wrap');
  blockChk.addEventListener('change', () => { actWrap.style.display = blockChk.checked ? '' : 'none'; });

  m.el.querySelector('#u-go').addEventListener('click', async () => {
    const goBtn = m.el.querySelector('#u-go');
    goBtn.disabled = true;
    try {
      const r = await API.post('/subscriptions/unsubscribe', {
        senderAddr: item.senderAddr,
        senderName: item.senderName,
        blockFuture: blockChk.checked,
        futureAction: m.el.querySelector('#u-action').value,
        deleteExisting: !!m.el.querySelector('#u-del-old')?.checked,
      });
      m.close();
      toast(r.movedCount ? t('sub.unsub_done_moved', { name: item.senderName, n: r.movedCount }) : t('sub.unsub_done', { name: item.senderName }), 'ok');
      loadFolders();
      if (onDone) onDone(r);
    } catch (e) {
      toast(e.message, 'err');
      goBtn.disabled = false;
    }
  });
}

export function gotoFolder(type) {
  if (type === 'scheduled') return openScheduledView();
  if (type === 'subscriptions') return openSubscriptionsView();
  const f = state.folders.find(x => x.type === type);
  if (f) switchFolder(f.id);
}
export function refreshAll() { loadFolders(); loadMessages(); }
