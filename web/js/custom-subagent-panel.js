import { scanI18n, t } from './i18n.js';

const missing = () => ({ available: false, profiles: [], tools: [] });
const toolNames = new Set(['glob', 'grep', 'read_file', 'ls', 'write_file', 'edit_file']);
const isText = value => typeof value === 'string' && value.length > 0;
const endpoint = sid => `/api/sessions/${encodeURIComponent(sid)}/sa-custom`;

function snapshot(data) {
  if (data?.available === false) return missing();
  if (data?.available !== true || !isText(data.projectId) || !isText(data.revision) ||
      !Array.isArray(data.profiles) || !Array.isArray(data.tools)) throw Error('Invalid custom subagents response');
  return { available: true, projectId: data.projectId, revision: data.revision,
    profiles: data.profiles.filter(p => isText(p?.id) && isText(p.name) && typeof p.description === 'string' &&
      typeof p.systemPrompt === 'string' && Array.isArray(p.tools) &&
      Number.isInteger(p.maxIterations) && Number.isInteger(p.budgetTokens)),
    tools: [...new Set(data.tools.filter(tool => toolNames.has(tool)))],
  };
}

export function createCustomSubagentPanel(root) {
  root.innerHTML = `
    <header class="sa-custom-header">
      <h2 id="sa-custom-title" data-i18n="sa.custom.title"></h2>
      <button type="button" class="p-btn" data-action="add" data-i18n="sa.custom.add" hidden></button>
    </header>
    <p class="sa-custom-note" data-i18n="sa.custom.project" hidden></p>
    <p class="sa-custom-status" role="status"></p>
    <button type="button" class="p-btn" data-action="retry" data-i18n="sa.custom.retry" hidden></button>
    <ul class="sa-custom-list" hidden></ul>
    <form class="p-card sa-custom-form" hidden>
      <h3 class="sa-custom-editor-title"></h3>
      <fieldset class="sa-custom-fields">
        <label><span data-i18n="sa.custom.name"></span><input class="p-input" name="name" required maxlength="60" autocomplete="off"></label>
        <label><span data-i18n="sa.custom.description"></span><input class="p-input" name="description" maxlength="300"></label>
        <label><span data-i18n="sa.custom.prompt"></span><textarea class="p-input" name="systemPrompt" required maxlength="12000" rows="5"></textarea></label>
        <div class="sa-custom-limits">
          <label><span data-i18n="sa.custom.iterations"></span><input class="p-input" name="maxIterations" type="number" required min="1" max="60" step="1"></label>
          <label><span data-i18n="sa.custom.budget"></span><input class="p-input" name="budgetTokens" type="number" required min="256" max="64000" step="1"></label>
        </div>
        <fieldset class="sa-custom-tools"><legend data-i18n="sa.custom.tools"></legend><div></div></fieldset>
      </fieldset>
      <p class="sa-custom-confirm"></p>
      <div class="sa-custom-actions">
        <button type="submit" class="p-btn-primary" data-action="submit"></button>
        <button type="button" class="p-btn" data-action="cancel" data-i18n="sa.custom.cancel"></button>
      </div>
    </form>`;
  const q = selector => root.querySelector(selector);
  const form = /** @type {HTMLFormElement} */ (q('form'));
  const field = name => /** @type {HTMLInputElement | HTMLTextAreaElement} */ (form.elements.namedItem(name));
  const fields = /** @type {HTMLFieldSetElement} */ (q('.sa-custom-fields'));
  const list = q('.sa-custom-list'), status = q('.sa-custom-status'), note = q('.sa-custom-note');
  const toolList = q('.sa-custom-tools div'), confirmation = q('.sa-custom-confirm');
  const control = name => /** @type {HTMLButtonElement} */ (q(`[data-action="${name}"]`));
  const add = control('add'), retry = control('retry'), submit = control('submit'), cancel = control('cancel');
  let open = false, state = fresh('', undefined), renderedList, renderedDraft, renderedToolKey;

  function fresh(sid, hint) {
    return { sid, hint, data: null, read: null, writing: false, reread: false, draft: null, notice: '', refreshFailed: false };
  }
  const current = owner => open && owner === state;
  const known = () => state.data?.available === true && !state.read && !state.refreshFailed;
  const matching = (draft, data) => draft && data?.available && draft.projectId === data.projectId;
  const editable = () => known() && !state.writing;

  function focusAfter(button) {
    if (root.contains(document.activeElement) || document.activeElement === document.body) button?.focus({ preventScroll: true });
  }

  function start(profile, action = 'edit', opener = add) {
    if (!editable() || state.draft) return;
    state.notice = '';
    const remove = action === 'delete' || action === 'revoke';
    state.draft = { projectId: state.data.projectId, id: profile?.id, remove, action, name: profile?.name ?? '', opener };
    const values = profile ?? { name: '', description: '', systemPrompt: '', maxIterations: 12, budgetTokens: 8000, tools: [] };
    for (const key of ['name', 'description', 'systemPrompt', 'maxIterations', 'budgetTokens']) field(key).value = String(values[key]);
    renderedToolKey = undefined;
    state.draft.tools = new Set(values.tools.filter(tool => toolNames.has(tool)));
    render();
    (remove ? cancel : field('name')).focus();
  }

  function renderRows() {
    list.replaceChildren();
    for (const profile of state.data?.profiles ?? []) {
      const item = document.createElement('li'); item.className = 'p-card sa-custom-row';
      const title = document.createElement('div'); title.className = 'sa-custom-row-title';
      const name = document.createElement('strong'); name.textContent = profile.name; title.append(name);
      if (profile.generated === true) {
        const badge = document.createElement('span'); badge.className = 'sa-custom-origin';
        badge.dataset.i18n = 'sa.custom.generated'; badge.textContent = t('sa.custom.generated'); title.append(badge);
      }
      const description = document.createElement('p'); description.textContent = profile.description;
      const actions = document.createElement('div'); actions.className = 'sa-custom-actions';
      const writePaths = Array.isArray(profile.writePaths) ? profile.writePaths.filter(path => typeof path === 'string') : [];
      if (writePaths.length) {
        const scope = document.createElement('details'); scope.className = 'sa-custom-write-scope';
        const label = document.createElement('summary'); label.textContent = t('sa.custom.writeScope'); scope.append(label);
        const paths = document.createElement('pre'); paths.textContent = [profile.writeRoot, ...writePaths].filter(Boolean).join('\n'); scope.append(paths);
        item.append(title, description, scope);
      } else item.append(title, description);
      for (const action of (writePaths.length ? ['edit', 'revoke', 'delete'] : ['edit', 'delete'])) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'p-btn';
        button.dataset.rowAction = action;
        button.textContent = t(`sa.custom.${action}`);
        button.setAttribute('aria-label', t(`sa.custom.${action}Named`, { name: profile.name }));
        button.onclick = () => start(profile, action, button);
        actions.append(button);
      }
      item.append(actions); list.append(item);
    }
  }

  function renderTools(draft) {
    const available = state.data?.tools ?? [];
    const names = [...new Set([...available, ...draft.tools])];
    const key = JSON.stringify([available, names]);
    if (key === renderedToolKey && renderedDraft === draft) return;
    renderedToolKey = key;
    toolList.replaceChildren();
    for (const name of names) {
      const label = document.createElement('label');
      const input = document.createElement('input'); input.type = 'checkbox'; input.value = name; input.checked = draft.tools.has(name);
      const text = document.createElement('span'); text.textContent = available.includes(name) ? name : t('sa.custom.toolUnavailable', { name });
      input.onchange = () => {
        if (input.checked) draft.tools.add(name); else draft.tools.delete(name);
        // A removed permission may be dropped, never newly requested.
        if (!available.includes(name) && !input.checked) input.disabled = true;
        updateSubmit();
      };
      label.append(input, text); toolList.append(label);
    }
    if (!names.length) toolList.textContent = t('sa.custom.noTools');
  }

  function updateSubmit() {
    const draft = state.draft;
    const exists = !draft?.id || state.data?.profiles.some(p => p.id === draft.id && (draft.action !== 'revoke' || p.writePaths?.length));
    const toolsValid = draft?.remove || [...(draft?.tools ?? [])].every(tool => state.data?.tools.includes(tool));
    submit.disabled = !editable() || !matching(draft, state.data) || !exists || !toolsValid;
  }

  function render() {
    const draft = state.draft;
    const ready = known(), canEdit = editable(), showForm = matching(draft, state.data);
    note.hidden = !ready;
    add.hidden = !ready; add.disabled = !canEdit || !!draft;
    retry.hidden = !state.refreshFailed; retry.disabled = !!state.read || state.writing;
    list.hidden = !ready || !state.data?.profiles.length;
    if (renderedList !== state.data) { renderedList = state.data; renderRows(); }
    for (const button of list.querySelectorAll('button')) button.disabled = !canEdit || !!draft;
    form.hidden = !showForm;
    const exists = !draft?.id || state.data?.profiles.some(p => p.id === draft.id);
    const key = state.read ? 'loading' : state.refreshFailed ? 'loadFailed' :
      (ready && draft && !exists) ? 'removed' : state.notice || (!ready ? 'unavailable' : !state.data.profiles.length ? 'empty' : '');
    status.textContent = key ? t(`sa.custom.${key}`) : '';
    if (!showForm) {
      if (renderedDraft) { form.reset(); toolList.replaceChildren(); confirmation.textContent = ''; }
      renderedDraft = undefined;
      return;
    }
    fields.hidden = draft.remove; fields.disabled = state.writing || draft.remove;
    const currentProfile = state.data?.profiles.find(p => p.id === draft.id);
    confirmation.hidden = !draft.remove && !currentProfile?.writePaths?.length;
    confirmation.textContent = draft.remove ? t(`sa.custom.${draft.action === 'revoke' ? 'revokeConfirm' : 'confirm'}`, { name: draft.name })
      : currentProfile?.writePaths?.length ? t('sa.custom.editRevokes') : '';
    q('.sa-custom-editor-title').textContent = t(`sa.custom.${draft.remove ? draft.action : draft.id ? 'edit' : 'add'}`);
    submit.textContent = t(`sa.custom.${draft.remove ? draft.action : 'save'}`);
    submit.className = draft.remove ? 'p-btn-danger' : 'p-btn-primary';
    cancel.disabled = state.writing;
    if (!draft.remove) renderTools(draft);
    renderedDraft = draft;
    updateSubmit();
  }

  function accept(owner, data) {
    if (owner.draft && !matching(owner.draft, data)) {
      owner.draft = null;
      owner.notice = 'projectChanged';
    }
    owner.data = data;
  }

  async function refresh(owner = state) {
    if (!current(owner)) return;
    if (owner.writing) { owner.reread = true; return; }
    owner.read?.abort();
    if (!owner.sid) { accept(owner, missing()); render(); return; }
    const request = new AbortController(); owner.read = request; owner.refreshFailed = false;
    render();
    try {
      const res = await fetch(endpoint(owner.sid), { cache: 'no-store', signal: request.signal });
      const data = [403, 404, 405].includes(res.status) ? missing() : res.ok ? snapshot(await res.json()) : null;
      if (!data) throw Error('Could not load custom subagents');
      if (!current(owner) || owner.read !== request) return;
      // The session store may already know about a move that the response predates.
      if (data.available && owner.hint !== undefined && data.projectId !== owner.hint) {
        accept(owner, missing());
        owner.notice = 'projectChanged';
      } else accept(owner, data);
    } catch {
      if (current(owner) && owner.read === request) owner.refreshFailed = true;
    } finally {
      if (current(owner) && owner.read === request) { owner.read = null; render(); }
    }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    const owner = state, draft = owner.draft, data = owner.data;
    if (!current(owner) || submit.disabled || !editable() || !matching(draft, data)) return;
    const body = { projectId: draft.projectId, revision: data.revision };
    if (draft.remove) body.id = draft.id;
    else {
      const profile = { ...(draft.id ? { id: draft.id } : {}), name: field('name').value.trim(),
        description: field('description').value.trim(), systemPrompt: field('systemPrompt').value.trim(),
        tools: [...draft.tools], maxIterations: Number(field('maxIterations').value), budgetTokens: Number(field('budgetTokens').value) };
      if (!profile.name || !profile.systemPrompt || !form.reportValidity()) { owner.notice = 'invalid'; render(); return; }
      body.profile = profile;
    }
    owner.writing = true; owner.notice = ''; render();
    let reread = false, saved = false;
    try {
      const res = await fetch(endpoint(owner.sid), { method: draft.action === 'revoke' ? 'PATCH' : draft.remove ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!current(owner)) return;
      if (res.status === 409) { owner.notice = 'conflict'; reread = true; return; }
      if ([403, 404, 405].includes(res.status)) { owner.notice = 'projectChanged'; reread = true; return; }
      if (!res.ok) { owner.notice = 'writeFailed'; return; }
      const next = snapshot(await res.json());
      if (!current(owner)) return;
      if (!matching(draft, next)) { owner.notice = 'projectChanged'; reread = true; return; }
      owner.draft = null;
      accept(owner, next);
      owner.notice = draft.action === 'revoke' ? 'revoked' : draft.remove ? 'deleted' : 'saved'; saved = true;
    } catch {
      // An uncertain write is never replayed. Re-read before offering retry.
      if (current(owner)) { owner.notice = 'writeFailed'; reread = true; }
    } finally {
      if (current(owner)) {
        const shouldFocus = saved && (form.contains(document.activeElement) || document.activeElement === document.body);
        owner.writing = false;
        if (reread || owner.reread) { owner.reread = false; void refresh(owner); }
        else render();
        if (shouldFocus) (add.hidden ? status : add).focus({ preventScroll: true });
      }
    }
  };
  cancel.onclick = () => {
    if (state.writing || !state.draft) return;
    const opener = state.draft.opener;
    state.draft = null; state.notice = ''; render();
    focusAfter(opener?.isConnected && !opener.disabled ? opener : add);
  };
  form.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    if (!event.isComposing) { event.preventDefault(); cancel.click(); }
  });
  add.onclick = () => start();
  retry.onclick = () => void refresh();
  status.tabIndex = -1;
  scanI18n(root);
  document.addEventListener('langchange', () => {
    if (!open) return;
    // Keep the form and its native field values mounted across translations.
    for (const button of list.querySelectorAll('[data-row-action]')) {
      const action = button.dataset.rowAction;
      button.textContent = t(`sa.custom.${action}`);
      button.setAttribute('aria-label', t(`sa.custom.${action}Named`, { name: button.closest('li').querySelector('strong').textContent }));
    }
    for (const badge of list.querySelectorAll('.sa-custom-origin')) badge.textContent = t('sa.custom.generated');
    for (const title of list.querySelectorAll('.sa-custom-write-scope summary')) title.textContent = t('sa.custom.writeScope');
    renderedToolKey = undefined; render();
  });
  return {
    select(sid, hint) {
      if (sid === state.sid && hint === state.hint) return;
      const previous = state;
      if (sid === previous.sid && previous.data?.available && hint === previous.data.projectId) {
        previous.hint = hint;
        return;
      }
      previous.read?.abort();
      state = fresh(sid, hint);
      if (open) void refresh();
    },
    show() { if (!open) { open = true; void refresh(); } },
    hide() {
      open = false; state.read?.abort();
      // The next open revalidates membership and revision before showing data.
      state = fresh(state.sid, state.hint);
      render();
    },
    invalidate() { void refresh(); },
  };
}
