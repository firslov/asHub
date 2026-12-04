/* Shared verbatim with remote/public/conversation-presentation.js. Pure presentation and lifecycle rules; callers own session and transport state. */
(() => {
  // Event schema v1: completion means execution ended, not that the user's
  // overall task succeeded. A failed child/tool attempt never changes the
  // main turn's outcome. Legacy providers may express failure in any of
  // these fields; lightweight replay must retain them.
  function diagnosticState(result) {
    if (!result || typeof result !== 'object') return 'pending';
    if (result.cancelled === true) return 'cancelled';
    if (result.success === false || result.isError === true || result.error
      || (Number.isFinite(result.exitCode) && result.exitCode !== 0)) return 'failed';
    if (result.degraded === 'budget' || result.degraded === 'iterations') return 'partial';
    return 'ended';
  }

  // Cleanup can emit processing-done after an error or cancellation. The
  // terminal outcome is sticky until an explicit new processing-start.
  function turnLifecycle(name, previous = '') {
    if (name === 'agent:processing-start') return { started: true, outcome: '' };
    if (name === 'agent:error') return { started: false, outcome: 'error' };
    if (name === 'agent:cancelled') return { started: false, outcome: 'stopped' };
    if (name === 'agent:processing-done') return { started: false,
      outcome: previous === 'error' || previous === 'stopped' ? previous : 'done' };
    return null;
  }

  // Async collaborators may outlive a normally completed main turn. A
  // stopped/failed turn never resumes its indicator because of late events.
  function activityState({ finished = '', sealed = false, pending = 0,
    thinking = false, delegated = 0, waiting = false } = {}) {
    const running = !finished ? !sealed || pending > 0 || thinking || delegated > 0
      : finished === 'done' && delegated > 0;
    return running ? waiting ? 'waiting' : 'running' : 'settled';
  }

  // Branch reconstruction timestamps describe the rebuild, not the original work.
  function activityTimestamp(meta) {
    if (!meta || /^hub:.*:branch:\d+$/.test(meta.id || '')) return null;
    const value = meta.ts;
    if ((typeof value !== 'number' && typeof value !== 'string') || value === '') return null;
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    const pad = n => String(n).padStart(2, '0');
    const label = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
    return { iso: date.toISOString(), label,
      title: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${label}` };
  }

  function renderActivityTime(node, value) {
    node.hidden = !value;
    node.textContent = value?.label || '';
    node.dateTime = value?.iso || '';
    node.title = value?.title || '';
  }

  function toolActivityKey(tool) {
    const name = tool?.name || tool?.toolName || '', kind = tool?.kind;
    if (name === 'conversation_wait') return 'activity.collaboration.wait';
    if (/^conversation_(send|read|list|task|deliver)$/.test(name)) return 'activity.delegating';
    if (kind === 'read' || /^(read|read_file|ls|list_files)$/.test(name)) return 'activity.reading';
    if (kind === 'search' || /^(grep|glob|search|web_search|web_fetch)$/.test(name)) return 'activity.searching';
    if (kind === 'edit' || kind === 'write' || /^(write|edit|write_file|edit_file|apply_patch)$/.test(name)) return 'activity.writing';
    return 'activity.working';
  }

  // Labels describe an operation, never claim that it succeeded.
  function toolDisplayName(tool, language = 'en') {
    const name = tool?.name || tool?.toolName || '';
    const labels = {
      conversation_wait: ['等待协作结果', 'Wait for collaborators'],
      conversation_send: ['发送协作消息', 'Send collaboration message'],
      conversation_read: ['查看对话进展', 'Read conversation progress'],
      conversation_list: ['查看项目成员', 'List project members'],
      conversation_task: ['查看协作结果', 'Read collaboration result'],
      conversation_deliver: ['提交协作成果', 'Submit collaboration result'],
      read_file: ['读取文件', 'Read file'], read: ['读取文件', 'Read file'],
      ls: ['查看目录', 'List directory'], list_files: ['查看目录', 'List directory'],
      grep: ['搜索内容', 'Search content'], glob: ['查找文件', 'Find files'],
      web_search: ['搜索网页', 'Search the web'], web_fetch: ['读取网页', 'Read web page'],
      write_file: ['写入文件', 'Write file'], edit_file: ['编辑文件', 'Edit file'],
      apply_patch: ['修改文件', 'Apply changes'], bash: ['运行命令', 'Run command'],
    };
    const pair = Object.hasOwn(labels, name) ? labels[name] : null;
    return pair ? pair[language === 'zh' ? 0 : 1] : String(tool?.title || name || (language === 'zh' ? '工具调用' : 'Tool call'));
  }

  function thinkingPreview(text) {
    // Preview only: full source remains available in the expanded content.
    const plain = String(text ?? '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/(?:\*\*|__)([\s\S]*?)(?:\*\*|__)/g, '$1')
      .replace(/`([^`]+)`/g, '$1').replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/\s+/g, ' ').trim();
    const chars = Array.from(plain);
    return chars.length > 100 ? chars.slice(0, 100).join('') + '…' : plain;
  }

  function renderThinkingContent(target, text) { renderProse(target, text, null); }
  function renderHistoryContent(target, text, bindFile, math) { renderProse(target, text, { bindFile, math }); }

  // Render only the formulas found by the shared extractor. Opaque markers
  // let the HTML renderer keep treating all source HTML as plain text.
  function historyMath(raw, math) {
    if (!math?.extractMath || !math?.renderMathIn) return null;
    let nonce = 0;
    while (raw.includes(`\uE000${nonce}:`)) nonce++;
    const marker = `\uE000${nonce}:`;
    const pattern = new RegExp(`${marker}(\\d+)\uE001`, 'g');
    const formulas = [];
    const source = math.extractMath(raw, (tex, display, original) => {
      const index = formulas.push({ tex, display, original }) - 1;
      return `${marker}${index}\uE001`;
    });
    if (!formulas.length) return null;
    const restore = value => typeof value === 'string'
      ? value.replace(pattern, (token, index) => formulas[index]?.original ?? token) : value;
    return { source, restore, render(target) {
      const nodes = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      const matches = [];
      for (let node; (node = nodes.nextNode());) if (node.data.includes(marker)) matches.push(node);
      for (const node of matches) {
        if (node.parentElement?.closest('code, pre')) { node.data = restore(node.data); continue; }
        const parts = document.createDocumentFragment();
        let end = 0;
        for (const match of node.data.matchAll(pattern)) {
          const formula = formulas[match[1]];
          if (!formula) continue;
          parts.append(node.data.slice(end, match.index));
          const span = document.createElement('span'); span.className = 'math-tex'; span.dataset.tex = formula.tex;
          if (formula.display) span.dataset.display = '1';
          parts.append(span); end = match.index + match[0].length;
        }
        parts.append(node.data.slice(end)); node.replaceWith(parts);
      }
      math.renderMathIn(target);
    } };
  }

  function renderProse(target, text, history) {
    const formatted = history ? 'history-formatted' : 'thinking-formatted';
    const raw = String(text ?? '');
    target.classList?.remove(formatted);
    target.textContent = raw;
    const parser = globalThis.marked, purifier = globalThis.DOMPurify;
    if (!parser?.parse || !parser.Renderer || !purifier?.sanitize) return;
    const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[ch]);
    const formulas = historyMath(raw, history?.math);
    const restore = value => formulas ? formulas.restore(value) : value;
    const renderer = new parser.Renderer();
    renderer.checkbox = ({ checked }) => checked ? '☑ ' : '☐ ';
    renderer.html = ({ text }) => escape(restore(text));
    const tags = ['p','strong','em','del','code','pre','ul','ol','li','blockquote','br','hr','table','thead','tbody','tr','th','td'];
    const attrs = ['start'];
    if (history) {
      // Only the owning client can bind a workspace file. No href or src is
      // present while parsing; reopening a transcript never fetches an image.
      const ref = (label, href, title) => `<span data-history-file="${escape(restore(href))}"${title ? ` title="${escape(restore(title))}"` : ''}>${label}</span>`;
      renderer.link = function ({ tokens, href, title }) { return ref(this.parser.parseInline(tokens) || escape(restore(title || href)), href, title); };
      renderer.image = function ({ tokens, href, title }) {
        const label = this.parser.parseInline(tokens) || escape(restore(title) || (document.documentElement.lang.startsWith('zh') ? '图片' : 'Image'));
        return ref(label, href, title);
      };
      tags.push('span','h1','h2','h3','h4','h5','h6'); attrs.push('data-history-file','title');
    } else {
      // Diagnostics intentionally expose their reference addresses as inert text.
      renderer.link = function ({ tokens, href, title }) {
        const label = this.parser.parseInline(tokens), address = escape(href);
        return label + (label === address ? '' : ' (' + address + ')') + (title ? ' — ' + escape(title) : '');
      };
      renderer.image = ({ text, href, title }) => escape(text) + ' (' + escape(href) + ')' + (title ? ' — ' + escape(title) : '');
      renderer.heading = function ({ tokens }) { return '<p><strong>' + this.parser.parseInline(tokens) + '</strong></p>\n'; };
    }
    try {
      target.innerHTML = purifier.sanitize(parser.parse(formulas?.source ?? raw, { renderer }), { ALLOWED_TAGS: tags, ALLOWED_ATTR: attrs, ALLOW_DATA_ATTR: false });
      if (history) for (const node of target.querySelectorAll('[data-history-file]')) {
        const a = document.createElement('a');
        // A linked image has one activation target, not two nested links.
        try { if (!node.closest('a')) history.bindFile?.(a, node.dataset.historyFile); } catch { /* Malformed references stay plain labels. */ }
        if (a.hasAttribute('href')) {
          if (node.title) a.title = node.title;
          a.append(...node.childNodes); node.replaceWith(a);
        } else node.replaceWith(...node.childNodes);
      }
      formulas?.render(target);
      target.classList?.add(formatted);
    } catch { target.textContent = raw; }
  }

  function usageMetrics(usage = {}, contextWindow = 0) {
    const finite = value => Number.isFinite(value) && value >= 0;
    const count = value => finite(value) ? value : 0;
    const input = count(usage.prompt_tokens), output = count(usage.completion_tokens);
    const cacheHit = count(usage.prompt_cache_hit_tokens), cacheMiss = count(usage.prompt_cache_miss_tokens);
    const cacheTotal = cacheHit + cacheMiss;
    const cacheRatio = cacheTotal > 0 ? cacheHit / cacheTotal : 0;
    return {
      input, output,
      // Some providers include additional billable tokens in the total.
      total: finite(usage.total_tokens) ? usage.total_tokens : input + output,
      cacheHit, cacheMiss, cacheRatio,
      cacheReported: usage.cache_reported !== false,
      hasCache: cacheTotal > 0,
      // A near-perfect hit rate must not round up to a perfect 100%.
      cachePercent: Math.floor(cacheRatio * 1000) / 10,
      contextPercent: finite(contextWindow) && contextWindow > 0 ? Math.round(input / contextWindow * 100) : null,
    };
  }

  function parseCompactionNotice(message) {
    if (typeof message !== 'string') return null;
    const match = /^\((?:compacted|auto-compacted|context overflow — compacted):? ~(\d+|\d{1,3}(?:,\d{3})+) → ~(\d+|\d{1,3}(?:,\d{3})+) tokens(?:, evicted \d+|, retrying)?\)$/.exec(message);
    if (!match) return null;
    const beforeTokens = Number(match[1].replaceAll(',', '')), afterTokens = Number(match[2].replaceAll(',', ''));
    return Number.isSafeInteger(beforeTokens) && beforeTokens > 0 && Number.isSafeInteger(afterTokens) && afterTokens >= 0
      ? { beforeTokens, afterTokens } : null;
  }

  const compactionStates = new WeakMap();
  const compactionBoundaries = new Set(['agent:query', 'agent:processing-start', 'agent:processing-started', 'agent:processing-done', 'agent:cancelled', 'agent:error', 'hub:compaction-gap']);
  function observeCompaction(owner, name, payload) {
    const state = compactionStates.get(owner);
    if (!state) return;
    if (compactionBoundaries.has(name) || (name === 'agent:response-segment' && payload?.text?.trim?.()) ||
        (name === 'agent:response-chunk' && Array.isArray(payload?.blocks) && payload.blocks.some(b => b?.type === 'text' && b.text?.trim?.())) ||
        (name === 'agent:response-done' && payload?.response?.trim?.())) state.last = null;
  }
  function resetCompactions(owner) { compactionStates.delete(owner); }

  function renderCompaction(records, locale, node) {
    const payload = records.at(-1);
    const zh = locale === 'zh', pick = (a,b) => zh ? a : b;
    const valid = n => Number.isFinite(n) && n >= 0;
    const short = n => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(Math.round(n));
    const opened = node.open, focused = node.contains(document.activeElement);
    node.className = 'compaction-marker';
    const summary = document.createElement('summary');summary.className = 'cm-summary';
    const title = document.createElement('span');title.className = 'cm-title';title.textContent = records.length > 1 ? pick(`本轮已整理 ${records.length} 次`,`${records.length} compactions this turn`) : pick('上下文已整理','Context compacted');
    const info = [];
    if (Number.isSafeInteger(payload.evictedCount) && payload.evictedCount > 0) info.push(pick(`累计覆盖 ${payload.evictedCount} 条记录`,`${payload.evictedCount} records covered`));
    if (valid(payload.beforeTokens) && payload.beforeTokens > 0 && valid(payload.afterTokens)) info.push(`~${short(payload.beforeTokens)} → ~${short(payload.afterTokens)}`);
    const metrics = document.createElement('span');metrics.className = 'cm-metrics';metrics.textContent = info.join(' · ');
    summary.append(title,metrics);
    const body = document.createElement('div');body.className = 'cm-details';
    for (const [i, entry] of records.entries()) {
      const rows = [];
      const time = activityTimestamp({ts: entry.ts});
      if (records.length > 1 || time) rows.push([records.length > 1 ? pick(`第 ${i + 1} 次`,`Run ${i + 1}`) : pick('时间','Time'), time?.label || '—']);
      if (records.length > 1 && Number.isSafeInteger(entry.evictedCount) && entry.evictedCount > 0)
        rows.push([pick('累计覆盖','Records covered'), String(entry.evictedCount)]);
      if (valid(entry.beforeTokens) && entry.beforeTokens > 0 && valid(entry.afterTokens)) rows.push([pick('上下文估算','Estimated context'),`${Math.round(entry.beforeTokens).toLocaleString()} → ${Math.round(entry.afterTokens).toLocaleString()} tokens`]);
      if (entry.mode === 'semantic' || entry.mode === 'fallback') rows.push([pick('整理方式','Method'),entry.mode === 'semantic' ? pick('语义整理','Semantic summary') : pick('保底整理','Fallback summary')]);
      if (valid(entry.elapsedMs)) rows.push([pick('整理耗时','Duration'),`${(entry.elapsedMs / 1000).toFixed(1)} s`]);
      const dl = document.createElement('dl');
      for (const [label,value] of rows) { const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=value;dl.append(dt,dd); }
      body.append(dl);
    }
    const note=document.createElement('p');note.textContent=payload.checkpointId
      ? pick('整理只影响模型上下文，不会删除聊天记录。Token 为估算值。','Compaction changes the model context, not the saved chat. Token counts are estimates.')
      : pick('Token 为上下文估算值，不代表实际计费。','Token counts estimate context size, not billed usage.');
    body.append(note);node.replaceChildren(summary,body);node.open=opened;
    if (focused) summary.focus({preventScroll:true});
  }

  function appendCompaction(owner, root, payload = {}, locale = 'zh', ts, insert = node => root.appendChild(node)) {
    if (!root) return false;
    const { checkpointId, evictedCount, beforeTokens, afterTokens, mode, elapsedMs } = payload ?? {};
    const data = { checkpointId, evictedCount, beforeTokens, afterTokens, mode, elapsedMs, ts };
    let state = compactionStates.get(owner);
    if (!state) compactionStates.set(owner, state = { seen: new Set(), last: null });
    // Distinct checkpoints can have identical token counts. Legacy notices
    // without an ID are never deduplicated or grouped by matching numbers.
    const id = typeof data.checkpointId === 'string' && data.checkpointId;
    if (id && state.seen.has(id)) return false;
    const previous = state.last;
    const group = id && previous?.records.at(-1)?.checkpointId && (previous.node.isConnected || root.contains(previous.node))
      ? previous : { node: document.createElement('details'), records: [] };
    if (id) state.seen.add(id);
    group.records.push(data);
    state.last = group;
    renderCompaction(group.records, locale, group.node);
    if (!group.node.parentNode) insert(group.node);
    return true;
  }

  function applyCompactionNotice(owner, root, message, locale = 'zh', ts, insert) {
    const stats = parseCompactionNotice(message);
    if (!stats || !root) return false;
    const group = compactionStates.get(owner)?.last;
    const last = group?.records.at(-1);
    if (group?.records.some(record => record.matchedNotice === message)) return true;
    if (last?.checkpointId && last.beforeTokens === stats.beforeTokens) {
      if (!last.matchedNotice) {
        Object.assign(last, stats, { matchedNotice: message });
        renderCompaction(group.records, locale, group.node);
        return true;
      }
    }
    appendCompaction(owner, root, stats, locale, ts, insert);
    return true;
  }

  async function readHistoryImage(first, read) {
    const chunks = [];
    let cursor = first, mime, length = 0;
    const seen = new Set();
    while (cursor && !seen.has(cursor) && seen.size < 64) {
      seen.add(cursor);
      const page = await read(cursor);
      if (!page) return null;
      const image = page.image;
      if (!/^image\/(?:png|jpe?g|gif|webp)$/i.test(image?.mimeType) || (mime && mime !== image.mimeType) ||
          typeof image?.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) throw Error('Invalid history image');
      mime = image.mimeType;
      length += image.data.length;
      if (length > 8 * 1024 * 1024) throw Error('History image too large');
      chunks.push(image.data);
      cursor = typeof page.more === 'string' ? page.more : null;
    }
    if (cursor || !mime) throw Error('Incomplete history image');
    return `data:${mime};base64,${chunks.join('')}`;
  }

  function historyActivity(info, { read, change, language = 'zh', stale = () => {} }) {
    if (typeof info?.cursor !== 'string' || !Number.isSafeInteger(info.count) || info.count < 1) return null;
    const zh = language !== 'en';
    const make = (tag, cls, text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text });
    const label = (en, cn) => zh ? cn : en;
    const root = make('details', 'history-activity');
    const title = make('summary', 'history-activity-title', label(`Tool history · ${info.count}`, `历史处理记录 · ${info.count} 项`));
    const list = make('div', 'history-activity-list');
    let next = info.cursor, loaded = false;
    const control = (parent, text, operation) => {
      const go = make('button', 'history-activity-more', text);
      go.type = 'button';
      const notice = make('span', 'history-activity-status'); notice.setAttribute('role', 'status');
      let pending = false;
      const run = async () => {
        if (pending || go.hidden || !go.isConnected) return;
        pending = true;
        go.setAttribute('aria-disabled', 'true'); notice.textContent = label('Loading…', '正在读取…');
        try { await operation(go); notice.textContent = ''; }
        catch (error) {
          if (go.isConnected && error?.name !== 'AbortError') {
            const expired = error?.stale || error?.status === 409;
            notice.textContent = expired ? label('History position expired. Reopen the conversation.', '历史位置已失效，请重新同步对话。')
              : label('Could not load. Try again.', '读取失败，请重试。');
            if (expired) stale();
          } else notice.textContent = '';
        } finally { pending = false; go.removeAttribute('aria-disabled'); }
      };
      go.addEventListener('click', run); parent.append(go, notice); return run;
    };
    const hide = go => { if (document.activeElement === go) title.focus({ preventScroll: true }); go.hidden = true; };
    const field = (parent, caption, value) => {
      if (typeof value?.text !== 'string' || !value.text) return;
      const section = make('div', 'history-activity-field');
      const pre = make('pre', '', value.text);
      section.append(make('div', 'history-activity-label', caption), pre); parent.append(section);
      let cursor = value.more;
      if (typeof cursor === 'string') control(section, label('Read more', '继续展开'), async go => {
        const result = await read(cursor);
        if (!result || !go.isConnected) return;
        if (typeof result.text !== 'string' || !result.text || result.more === cursor) throw Error('Invalid tool history detail');
        change(() => { pre.append(document.createTextNode(result.text)); cursor = result.more; if (!cursor) hide(go); });
      });
    };
    root.append(title, list);
    const load = control(root, label('Load tool records', '读取处理记录'), async go => {
      const page = await read(next);
      if (!page || !root.isConnected) return;
      if (!Array.isArray(page.records) || !page.records.length || page.more === next) throw Error('Invalid tool history page');
      change(() => {
        const batch = document.createDocumentFragment();
        for (const record of page.records) {
          const item = make('div', 'history-activity-item');
          item.append(make('div', 'history-activity-name', record.name ? toolDisplayName({ name: record.name }, language) : label('Tool', '工具')));
          field(item, label('Arguments', '参数'), record.input);
          field(item, label('Result', '结果'), record.output);
          if (record.imagesOmitted) item.append(make('div', 'history-activity-label', label('Image output not shown', '此处不加载工具图片')));
          batch.append(item);
        }
        list.prepend(batch); loaded = true; next = page.more;
        go.textContent = label('Load older tool records', '读取更早的处理记录');
        if (!next) hide(go);
      });
    });
    root.addEventListener('toggle', () => { if (root.open && !loaded) void load(); });
    return root;
  }

  // A classic script on remote and a side-effect ESM import on desktop.
  globalThis.AsHubConversationPresentation = Object.freeze({ eventVersion: 1, diagnosticState, turnLifecycle, activityState, activityTimestamp, renderActivityTime, toolActivityKey, usageMetrics, toolDisplayName, thinkingPreview, renderThinkingContent, renderHistoryContent, parseCompactionNotice, observeCompaction, resetCompactions, appendCompaction, applyCompactionNotice, readHistoryImage, historyActivity });
})();
