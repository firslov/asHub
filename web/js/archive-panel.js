import { t } from './i18n.js';
import { registerPanel } from './panel-manager.js';
import { confirmSidebarAction } from './sidebar.js';

const app = document.querySelector('.app');
const panel = document.getElementById('archive-panel');
const toggle = document.getElementById('archive-toggle');
const close = document.getElementById('archive-close');
const refresh = document.getElementById('archive-refresh');
const filter = document.getElementById('archive-filter');
const list = document.getElementById('archive-list');
const status = document.getElementById('archive-status');
const search = document.getElementById('archive-search');
const body = document.getElementById('archive-body');
const back = document.getElementById('archive-back');
const preview = document.getElementById('archive-preview');
const previewTitle = document.getElementById('archive-preview-title');
const previewStatus = document.getElementById('archive-preview-status');
const messages = document.getElementById('archive-messages');
let historyItem = null, historyRead = null, historyNotice = '', listScroll = 0;

let snapshot = [];
let loaded = false, loadError = false;
let readController, readSeq = 0;
let composing = false;
const restoring = new Set();
const restoreErrors = new Set();
const deleteErrors = new Map();
const rows = new Map();
const isOpen = () => !panel.hidden;
const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase();

function create(tag, className) {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function createRow(id) {
  const element = create('li', 'archive-row');
  element.dataset.sessionId = id;
  const link = create('button', 'archive-history');
  link.type = 'button';
  link.addEventListener('click', () => openHistory(id));
  const title = create('span', 'archive-title');
  const meta = create('span', 'archive-meta');
  const cwd = create('span', 'archive-cwd');
  const date = create('time', 'archive-date');
  meta.append(cwd, date);
  link.append(title, meta);
  const action = (cls, strokes) => {
    const b = create('button', `p-btn archive-action ${cls}`);
    b.type = 'button';
    b.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${strokes}"/></svg>`;
    const label = create('span', 'archive-action-label');
    b.append(label);
    return [b, label];
  };
  const [restore, restoreLabel] = action('archive-restore', 'M5.5 2.5 2.5 5.5l3 3M3 5.5h6a4 4 0 0 1 0 8H7');
  restore.addEventListener('click', () => void restoreSession(id));
  const [remove, removeLabel] = action('archive-delete', 'M2.5 4.5h11m-7.5 0V3h4v1.5m2 0-.5 8a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1l-.5-8M6.75 7v3.75M9.25 7v3.75');
  remove.setAttribute('aria-haspopup', 'dialog');
  const cleanup = create('button', 'p-btn archive-cleanup');
  cleanup.type = 'button';
  cleanup.setAttribute('aria-haspopup', 'dialog');
  for (const button of [link, restore, remove, cleanup]) {
    button.addEventListener('keydown', event => {
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
    });
  }
  remove.addEventListener('click', () => confirmDelete(id, remove));
  cleanup.addEventListener('click', () => confirmDelete(id, cleanup));
  const actions = create('div', 'archive-actions');
  actions.append(restore, remove, cleanup);
  const error = create('p', 'archive-row-error');
  error.setAttribute('role', 'status');
  error.id = `archive-row-status-${id}`;
  element.append(link, actions, error);
  return { element, link, title, cwd, date, restore, restoreLabel, remove, removeLabel, cleanup, error };
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function render() {
  const query = normalize(filter.value).trim();
  const remaining = new Set(snapshot.map(item => item.id));
  const focused = document.activeElement;
  let focusTarget;
  for (const [id, row] of rows) {
    if (remaining.has(id)) continue;
    // A local or another window's restore can remove the focused row.
    // Leave focus alone if the reader is already elsewhere.
    if (row.element.contains(focused)) {
      focusTarget = nextRowControl(row, remaining, focused === row.restore ? 'restore' : 'link');
    }
    row.element.remove();
    rows.delete(id);
    restoreErrors.delete(id);
    deleteErrors.delete(id);
  }
  let cursor = list.firstElementChild;
  let visible = 0;
  for (const item of snapshot) {
    const { id } = item;
    let row = rows.get(id);
    if (!row) { row = createRow(id); rows.set(id, row); }
    if (row.element !== cursor) list.insertBefore(row.element, cursor);
    cursor = row.element.nextElementSibling;
    const title = item.title || t('untitled');
    const cwd = item.cwd || '';
    row.element.hidden = !!query && !normalize(title).includes(query) && !normalize(cwd).includes(query);
    if (!row.element.hidden) ++visible;
    setText(row.title, title);
    setText(row.cwd, cwd);
    row.cwd.title = cwd;
    row.cwd.hidden = !cwd;
    const time = new Date(Number(item.startedAt || item.archivedAt || 0));
    row.date.hidden = !(time.getTime() > 0);
    if (!row.date.hidden) {
      row.date.dateTime = time.toISOString();
      setText(row.date, time.toLocaleDateString(document.documentElement.lang || undefined));
    }

    const pending = restoring.has(id);
    const caption = t(pending ? 'archive.restoring' : 'archive.restore');
    setText(row.restoreLabel, caption);
    row.restore.title = caption;
    row.restore.setAttribute('aria-label', `${caption}: ${title}`);
    // Native disabled would discard keyboard focus during the request.
    if (pending) row.restore.setAttribute('aria-disabled', 'true');
    else row.restore.removeAttribute('aria-disabled');
    setText(row.removeLabel, t('archive.deleteLabel'));
    row.remove.title = t('archive.delete');
    row.remove.setAttribute('aria-label', `${row.remove.title}: ${title}`);
    if (pending) row.remove.setAttribute('aria-disabled', 'true');
    else row.remove.removeAttribute('aria-disabled');
    const cleanup = item.pendingDeletion === true;
    if (cleanup && [row.link, row.restore, row.remove].includes(focused)) focusTarget = row.cleanup;
    row.restore.hidden = row.remove.hidden = cleanup;
    row.cleanup.hidden = !cleanup;
    row.link.tabIndex = cleanup ? -1 : 0;
    if (cleanup) row.link.setAttribute('aria-disabled', 'true');
    else row.link.removeAttribute('aria-disabled');
    setText(row.cleanup, t('archive.deleteRetry'));
    const note = deleteErrors.get(id) || (cleanup ? 'archive.deletePending' : restoreErrors.has(id) ? 'archive.restoreFailed' : '');
    row.error.hidden = !note;
    setText(row.error, note ? t(note) : '');
    for (const control of [row.restore, row.remove, row.cleanup]) {
      if (note) control.setAttribute('aria-describedby', row.error.id);
      else control.removeAttribute('aria-describedby');
    }
  }
  const notice = loadError ? 'archive.loadFailed'
    : !loaded && readController ? 'archive.loading'
    : loaded && !visible ? (query && snapshot.length ? 'archive.noMatch' : 'archive.empty')
    : '';
  status.hidden = !notice;
  setText(status, notice ? t(notice) : '');
  if (focusTarget && !historyItem) {
    const id = focusTarget.closest('li')?.dataset.sessionId;
    const retry = id ? rows.get(id)?.cleanup : undefined;
    const usable = node => node && !node.closest('[hidden]') && node.getAttribute('aria-disabled') !== 'true';
    (usable(focusTarget) ? focusTarget : usable(retry) ? retry : filter).focus();
  } else if (!historyItem && document.activeElement === document.body && focused instanceof HTMLElement && list.contains(focused)) {
    // Moving an existing row can blur its control even when it is still visible.
    (focused.closest('[hidden]') ? filter : focused).focus();
  }
}

function cancelRead() {
  ++readSeq;
  readController?.abort();
  readController = null;
}

async function readArchive() {
  if (!isOpen()) return;
  cancelRead();
  const seq = readSeq, controller = new AbortController();
  readController = controller;
  const current = () => isOpen() && seq === readSeq;
  loadError = false;
  render();
  try {
    const response = await fetch('/api/sessions/archived', { signal: controller.signal });
    if (!response.ok) throw new Error('Archive load failed');
    const items = await response.json();
    if (!current()) return;
    if (!Array.isArray(items)) throw new Error('Invalid archive response');
    const unique = new Set();
    snapshot = items.filter(item => {
      // Same ID contract as the Hub's session routes; never make arbitrary URLs navigable.
      if (typeof item?.id !== 'string' || !/^[0-9a-f]{4,32}$/i.test(item.id) || unique.has(item.id)) return false;
      unique.add(item.id);
      return true;
    });
    loaded = true;
    if (historyItem && !snapshot.some(item => item.id === historyItem.id && item.revision === historyItem.revision
        && !item.pendingDeletion)) exitHistory(document.activeElement === back || preview.contains(document.activeElement));
  } catch {
    if (current()) loadError = true;
  } finally {
    if (current()) { readController = null; render(); }
  }
}

function nextRowControl(row, remaining, control) {
  for (const direction of ['nextElementSibling', 'previousElementSibling']) {
    for (let other = row.element[direction]; other; other = other[direction]) {
      const id = other.dataset.sessionId;
      if (other.hidden || !remaining.has(id) || restoring.has(id)) continue;
      const neighbor = rows.get(id);
      for (const candidate of [neighbor?.[control], neighbor?.cleanup]) {
        if (candidate && !candidate.hidden && candidate.getAttribute('aria-disabled') !== 'true') return candidate;
      }
    }
  }
  return filter;
}

async function restoreSession(id) {
  const row = rows.get(id);
  if (!isOpen() || !row || row.element.hidden || restoring.has(id) || row.restore.hidden) return;
  restoring.add(id);
  restoreErrors.delete(id);
  render();
  try {
    const response = await fetch('/api/sessions/unarchive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    if (!response.ok) throw new Error('Archive restore failed');
  } catch {
    restoring.delete(id);
    if (snapshot.some(item => item.id === id)) restoreErrors.add(id);
    if (isOpen()) render();
    return;
  }
  snapshot = snapshot.filter(item => item.id !== id);
  restoreErrors.delete(id);
  if (isOpen()) render();
  restoring.delete(id);
  // The normal list and this drawer both re-read on this event. Starting the
  // new GET invalidates any GET that captured the archive before the POST.
  document.dispatchEvent(new CustomEvent('ash:sessions-changed'));
}

const deleteDeadlineMs = 12000;
function confirmDelete(id, opener) {
  const row = rows.get(id);
  const item = snapshot.find(entry => entry.id === id);
  if (!isOpen() || historyItem || !row || opener.hidden || row.element.hidden || restoring.has(id) || typeof item?.revision !== 'string') return;
  const { revision, pendingDeletion } = item;
  const title = item.title || t('untitled');
  const next = () => nextRowControl(row, new Set(snapshot.filter(entry => entry.id !== id).map(entry => entry.id)), 'link');
  const neighbor = next();
  const fallback = () => {
    if (!isOpen()) return toggle;
    const cleanup = rows.get(id)?.cleanup;
    if (cleanup && !cleanup.closest('[hidden]')) return cleanup;
    const focus = row.element.isConnected ? next() : neighbor;
    return focus.isConnected && !focus.closest('[hidden]') && focus.getAttribute('aria-disabled') !== 'true' ? focus : filter;
  };
  const fail = key => {
    if (snapshot.some(entry => entry.id === id)) deleteErrors.set(id, key);
    if (isOpen()) render();
    void readArchive();
  };
  confirmSidebarAction(opener, list, id, t(pendingDeletion ? 'archive.deleteRetry' : 'projects.deletePermanently'),
    t(pendingDeletion ? 'archive.deleteRetryConfirm' : 'archive.deleteConfirm'), async () => {
      if (!isOpen() || historyItem || restoring.has(id) || !snapshot.some(entry => entry.id === id && entry.revision === revision)) {
        fail('archive.deleteChanged'); return;
      }
      const signal = AbortSignal.timeout(deleteDeadlineMs);
      let response;
      try {
        response = await fetch(`/api/sessions/archived/${id}`, { method: 'DELETE', headers: { 'If-Match': `"${revision}"` }, signal });
      } catch { fail(signal.aborted ? 'archive.deleteUnknown' : 'archive.deleteFailed'); return; }
      if (!response.ok) {
        fail([404, 409, 412].includes(response.status) ? 'archive.deleteChanged' : 'archive.deleteFailed');
        return;
      }
      snapshot = snapshot.filter(entry => entry.id !== id);
      if (isOpen()) render();
      document.dispatchEvent(new CustomEvent('ash:sessions-changed'));
      return fallback();
  }, t('archive.deleteDetail', { title }), fallback);
}

function setHistoryNotice(key = '') {
  historyNotice = key;
  previewStatus.hidden = !key;
  setText(previewStatus, key ? t(key) : '');
}

function renderMessages(items) {
  let start = items.length;
  const earlier = create('button', 'p-btn archive-earlier');
  earlier.type = 'button';
  const thread = create('div', 'archive-thread');
  const prepend = (focus = false) => {
    const next = Math.max(0, start - 60);
    const batch = document.createDocumentFragment();
    for (const {role, text} of items.slice(next, start)) {
      const message = create('article', 'archive-message');
      const label = create('h3', 'archive-message-role');
      label.dataset.archiveLabel = role === 'user' ? 'archive.historyUser' : 'archive.historyAssistant';
      setText(label, t(label.dataset.archiveLabel));
      const content = create('div', 'archive-message-content');
      setText(content, text);
      // Archived text is inert: format Markdown without loading remote content,
      // allowing inline HTML controls, or following links out of the drawer.
      if (role === 'assistant' && window.marked?.parse && window.DOMPurify?.sanitize) {
        try {
          content.innerHTML = DOMPurify.sanitize(marked.parse(text), {
            ALLOWED_TAGS: ['p','br','em','strong','del','ol','ul','li','pre','code','blockquote','hr',
              'h1','h2','h3','h4','h5','h6','table','thead','tbody','tr','th','td'], ALLOWED_ATTR: [],
          });
          content.classList.add('archive-markdown');
        } catch { /* Keep the plain-text version. */ }
      }
      message.append(label, content);
      batch.append(message);
    }
    thread.prepend(batch);
    start = next;
    if (focus) {
      const message = /** @type {HTMLElement} */ (thread.firstElementChild);
      message.tabIndex = -1;
      message.focus();
    }
    earlier.hidden = start === 0;
  };
  earlier.dataset.archiveLabel = 'archive.historyEarlier';
  setText(earlier, t(earlier.dataset.archiveLabel));
  earlier.addEventListener('click', () => prepend(true));
  messages.replaceChildren(earlier, thread);
  prepend();
}

async function readHistory() {
  historyRead?.abort();
  const requested = historyItem;
  const controller = new AbortController();
  historyRead = controller;
  const current = () => !controller.signal.aborted && historyItem === requested && isOpen();
  messages.replaceChildren();
  setHistoryNotice('archive.historyLoading');
  try {
    const response = await fetch(`/api/sessions/archived/${requested.id}/history`, { signal: controller.signal });
    if (!response.ok) throw new Error('Archive history unavailable');
    const data = await response.json();
    if (!current()) return;
    if (!Array.isArray(data.messages) || !data.messages.every(item =>
      (item?.role === 'user' || item?.role === 'assistant') && typeof item.text === 'string')) throw new Error('Invalid history');
    if (data.messages.length) { renderMessages(data.messages); setHistoryNotice(); }
    else setHistoryNotice('archive.historyEmpty');
  } catch {
    if (current()) setHistoryNotice('archive.historyFailed');
  } finally {
    if (historyRead === controller) historyRead = null;
  }
}

function openHistory(id) {
  const item = snapshot.find(item => item.id === id);
  if (!isOpen() || historyItem || !item || item.pendingDeletion) return;
  historyItem = item;
  listScroll = body.scrollTop;
  search.hidden = body.hidden = true;
  back.hidden = preview.hidden = false;
  setText(previewTitle, item.title || t('untitled'));
  preview.scrollTop = 0;
  back.focus();
  void readHistory();
}

function exitHistory(restoreFocus = false) {
  if (!historyItem) return;
  const { id } = historyItem;
  historyItem = null;
  historyRead?.abort();
  historyRead = null;
  back.hidden = preview.hidden = true;
  search.hidden = body.hidden = false;
  messages.replaceChildren();
  setHistoryNotice();
  body.scrollTop = listScroll;
  if (restoreFocus) {
    const row = rows.get(id);
    (row && !row.element.hidden ? row.link : filter).focus({ preventScroll: true });
  }
}

if (panel && toggle && close && refresh && filter && list && status && search && body && back && preview && previewTitle && previewStatus && messages) {
  function setOpen(open) {
    panel.hidden = !open;
    app?.classList.toggle('archive-open', open);
    toggle.classList.toggle('active', open);
    toggle.setAttribute('aria-expanded', String(open));
    if (open) void readArchive();
    else { cancelRead(); exitHistory(); composing = false; }
  }

  registerPanel('archive', { toggleBtnId: 'archive-toggle', panelId: 'archive-panel',
    open: () => setOpen(true), close: () => setOpen(false) });
  close.addEventListener('click', () => { setOpen(false); toggle.focus(); });
  back.addEventListener('click', () => exitHistory(true));
  panel.addEventListener('keydown', event => {
    if (!historyItem || event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    exitHistory(true);
  });
  refresh.addEventListener('click', () => void (historyItem ? readHistory() : readArchive()));
  filter.addEventListener('input', () => { if (isOpen()) render(); });
  filter.addEventListener('compositionstart', () => { composing = true; });
  filter.addEventListener('compositionend', () => { composing = false; });
  filter.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (composing || event.isComposing || event.keyCode === 229)) event.stopPropagation();
  });
  document.addEventListener('langchange', () => {
    if (!isOpen()) return;
    render();
    if (!historyItem) return;
    setText(previewTitle, historyItem.title || t('untitled'));
    setHistoryNotice(historyNotice);
    for (const label of messages.querySelectorAll('[data-archive-label]')) {
      setText(label, t(label.getAttribute('data-archive-label')));
    }
  });
  document.addEventListener('ash:sessions-changed', () => void readArchive());
  document.addEventListener('ash:host-state-changed', event => {
    const domains = event.detail?.domains;
    if (!Array.isArray(domains) || domains.includes('sessions')) void readArchive();
  });
}
