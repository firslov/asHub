(() => {
  const token = value => typeof value === 'string' && value ? value : null;
  const element = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
  const signature = node => node.dataset.historyId || `${node.className}:${node.textContent.slice(0, 160)}`;
  let nextTextId = 0;
  const transcript = scroller => [...scroller.children].flatMap(node => node.matches('.conversation-history')
    ? [...node.querySelectorAll('.conversation-history-message')] : node.hidden ? [] : [node]);

  function capture(scroller) {
    if (!scroller.clientHeight) return null;
    const top = scroller.getBoundingClientRect().top;
    const node = transcript(scroller).find(item => item.getBoundingClientRect().bottom > top);
    return { node, key: node && signature(node), offset: node ? node.getBoundingClientRect().top - top : 0,
      distance: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop };
  }

  function restore(scroller, anchor) {
    if (!anchor || !scroller.clientHeight) return;
    const node = scroller.contains(anchor.node) ? anchor.node : anchor.key && transcript(scroller).find(item => signature(item) === anchor.key);
    if (node) scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
    else scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - anchor.distance;
  }

  function create(scroller, metadata, { read, current, onRead, onPosition, resync, bindFile }) {
    const root = element('section', 'conversation-history');
    root.setAttribute('aria-label', '对话历史'); root.tabIndex = -1;
    const rows = element('div', 'conversation-history-rows');
    const pinned = element('div', 'conversation-history-pinned');
    const tail = element('div', 'conversation-history-tail');
    const notice = element('p', 'conversation-history-note', '部分较长的处理记录请展开历史按需查看。');
    const ids = new Set(), requests = new Map();
    let initial = token(metadata.before), before = initial, pinnedId, stalePage = false, staleDetail = false;
    let paused = false, disposed = false, earlierLoaded = false, tailCursor;
    let activityReads = new AbortController();
    const available = () => !paused && !disposed && current() && root.isConnected;
    const activity = info => globalThis.AsHubConversationPresentation?.historyActivity(info, {
      read: async value => {
        if (!available()) return null;
        onRead();
        const signal = AbortSignal.any([activityReads.signal, AbortSignal.timeout(12000)]);
        const result = await read('detail', value, signal);
        signal.throwIfAborted();
        return available() ? result : null;
      }, change: move, stale: () => { staleDetail = true; refresh.hidden = false; },
    });
    const updateTail = info => {
      if (token(info?.cursor) === tailCursor) return;
      tailCursor = token(info?.cursor);
      const card = activity(info);
      tail.replaceChildren(...(card ? [card] : []));
    };
    const move = fn => {
      const anchor = root.isConnected && capture(scroller);
      fn();
      if (anchor) { restore(scroller, anchor); onPosition(); }
    };
    const control = (label, run) => {
      const line = element('div', 'conversation-history-control');
      const go = element('button', 'text-button conversation-history-action', label);
      go.type = 'button'; go.addEventListener('click', () => run());
      const status = element('p', 'conversation-history-status'); status.setAttribute('role', 'status');
      line.append(go, status);
      return { line, go, status, label };
    };
    const page = control('查看更早消息', () => {
      void run(page, 'before', before, result => {
        if (!Array.isArray(result?.messages) || token(result.before) === before) throw Error('Invalid history page');
        before = token(result.before);
        earlierLoaded = true;
        insert(result.messages, true);
        if (!before) hideAction(page.go, rows.querySelector('.conversation-history-message') || root);
      });
    });
    const refresh = element('button', 'text-button conversation-history-refresh', '重新同步对话');
    refresh.type = 'button'; refresh.hidden = true;
    refresh.addEventListener('click', () => { if (available()) resync(); });
    root.append(page.line, refresh, notice, pinned, rows, tail);

    function hideAction(button, fallback) {
      if (document.activeElement === button) fallback.focus({ preventScroll: true });
      button.hidden = true;
    }
    async function run(action, mode, cursor, apply, load = (value, signal) => read(mode, value, signal)) {
      if (!cursor || !available() || requests.has(action)) return;
      onRead();
      const request = new AbortController(); requests.set(action, request);
      const valid = () => available() && requests.get(action) === request;
      // The request map blocks reactivation without blurring the focused button.
      move(() => { action.go.setAttribute('aria-disabled', 'true'); action.status.textContent = '正在读取…'; });
      try {
        const result = await load(cursor, AbortSignal.any([request.signal, AbortSignal.timeout(12000)]));
        if (!valid()) return;
        move(() => { apply(result); action.status.textContent = ''; visibility(); });
      } catch (error) {
        if (!valid()) return;
        move(() => {
          if (error.status === 409) {
            if (mode === 'before') stalePage = true;
            else staleDetail = true;
            action.status.textContent = '历史位置已失效，请重新同步对话。';
            refresh.hidden = false; hideAction(action.go, refresh);
          } else if (error.status === 404) {
            action.status.textContent = '此历史记录不存在或不再共享。';
            hideAction(action.go, action.line.parentElement.closest('.conversation-history-message') || root);
          } else action.status.textContent = '无法读取历史，请重试。';
        });
      } finally {
        if (valid()) { requests.delete(action); action.go.removeAttribute('aria-disabled'); }
      }
    }
    function row(message, pin = false) {
      const user = message.role === 'user';
      const article = element('article', `conversation-history-message history-${message.role}${user ? ' message user' : ''}`);
      article.tabIndex = -1; article.dataset.historyId = message.id;
      article.setAttribute('aria-label', user ? (pin ? '最近的提问' : '你') : '助手');
      const presentation = globalThis.AsHubConversationPresentation;
      const body = element('div', user ? 'conversation-history-text' : 'message reply conversation-history-text');
      let text = message.text, more = token(message.more);
      const render = () => {
        if (user || !presentation?.renderHistoryContent) body.textContent = text;
        else presentation.renderHistoryContent(body, text, bindFile, globalThis.AsHubMath);
      };
      const card = !pin && activity(message.activity);
      if (card) article.append(card);
      render(); article.append(body);
      for (const cursor of (Array.isArray(message.images) ? message.images.slice(0,8) : [])) {
        if (!token(cursor)) continue;
        const attachment = control('查看图片', () => {
          void run(attachment, 'detail', cursor, result => {
            const image = element('img', 'conversation-history-image'); image.alt = '对话附件';
            image.src = result.src;
            if (document.activeElement === attachment.go) article.focus({preventScroll:true});
            attachment.line.replaceWith(image);
          }, async (value, signal) => {
            const src = await presentation.readHistoryImage(value, next => read('detail', next, signal));
            const preload = new Image(); preload.src = src; await preload.decode();
            return {src};
          });
        });
        article.append(attachment.line);
      }
      if (more) {
        const detail = control(user ? '展开此消息' : '展开此回复', () => {
          void run(detail, 'detail', more, result => {
            if (typeof result?.text !== 'string' || !result.text || token(result.more) === more) throw Error('Invalid history detail');
            text += result.text; more = token(result.more); render();
            if (more) detail.go.textContent = '继续展开';
            else { hideAction(detail.go, article); detail.line.hidden = true; }
          });
        });
        body.id = `history-text-${++nextTextId}`;
        detail.line.classList.add('conversation-history-detail');
        detail.go.classList.add('conversation-history-expand');
        detail.go.setAttribute('aria-controls', body.id);
        article.append(detail.line);
      }
      const when = presentation?.activityTimestamp({ts: message.ts});
      if (when) {
        const time = element('time', 'conversation-history-time');
        presentation.renderActivityTime(time, when);
        article.append(time);
      }
      return article;
    }
    const validRow = item => typeof item?.id === 'string' && item.id && ['user', 'assistant'].includes(item.role) && typeof item.text === 'string';
    function insert(messages, prepend = false) {
      const batch = document.createDocumentFragment();
      for (const item of messages) {
        if (!validRow(item) || ids.has(item.id)) continue;
        ids.add(item.id);
        if (item.id === pinnedId) pinned.replaceChildren();
        batch.append(row(item));
      }
      if (prepend) rows.prepend(batch); else rows.append(batch);
    }
    function stop() {
      paused = true;
      for (const [action, request] of requests) {
        request.abort(); action.go.removeAttribute('aria-disabled'); action.status.textContent = '';
      }
      requests.clear();
      activityReads.abort();
      activityReads = new AbortController();
    }
    function visibility() { root.hidden = page.go.hidden && !page.status.textContent && !ids.size && !pinned.childElementCount && !tail.childElementCount && notice.hidden; }
    page.go.hidden = !before; notice.hidden = !metadata.limited;
    updateTail(metadata.activity);
    if (validRow(metadata.pinned)) { pinnedId = metadata.pinned.id; pinned.append(row(metadata.pinned, true)); }
    if (Array.isArray(metadata.context)) insert(metadata.context);
    visibility();
    return {
      root, boundary: token(metadata.boundary), pause: stop,
      resume(next) {
        move(() => {
          const renewed = token(next.before);
          if (next.canonical && Array.isArray(next.context)) {
            const incoming = new Set(next.context.map(message => message?.id));
            const overlap = [...rows.children].some(node => incoming.has(node.dataset.historyId));
            if (!earlierLoaded || !overlap) {
              for (const node of [...rows.children]) if (!incoming.has(node.dataset.historyId)) {
                ids.delete(node.dataset.historyId); node.remove();
              }
              earlierLoaded = false;
              before = renewed; page.go.hidden = !before; page.status.textContent = '';
            }
          }
          // On a stale cursor restart from the fresh snapshot; existing IDs
          // keep already-read pages from appearing twice.
          if (stalePage || (initial !== renewed && before === initial)) {
            before = renewed; page.go.hidden = !before; page.status.textContent = '';
            stalePage = false; refresh.hidden = !staleDetail;
          }
          initial = renewed;
          const nextPin = validRow(next.pinned) ? next.pinned : null;
          if (pinnedId !== (nextPin?.id ?? undefined)) {
            pinnedId = nextPin?.id;
            pinned.replaceChildren();
            if (nextPin && !ids.has(pinnedId)) pinned.append(row(nextPin, true));
          }
          if (Array.isArray(next.context)) insert(next.context);
          updateTail(next.activity);
          paused = false; notice.hidden = !next.limited; visibility();
        });
      },
      dispose() { disposed = true; stop(); root.remove(); },
    };
  }

  globalThis.AsHubConversationHistory = Object.freeze({ create, capture, restore });
})();
