/* Basic, read-only viewers; PDF.js is loaded only when a PDF is opened. */
(() => {
  const registry = globalThis.AsHubFilePreview;
  const ext = name => name.split('.').pop().toLowerCase();
  async function renderImage(c) {
    const suffix = ext(c.name), vector = suffix === 'svg';
    const types = {png:'png',jpg:'jpeg',jpeg:'jpeg',gif:'gif',webp:'webp',bmp:'bmp',avif:'avif',svg:'svg+xml'};
    // Keep SVG in the browser's inert image mode. Never insert its markup,
    // navigate to the blob, or display it in a frame.
    const url = URL.createObjectURL(new Blob([c.blob], {type:'image/'+types[suffix]})); c.cleanup(() => URL.revokeObjectURL(url));
    const img = c.element('img', 'artifact-preview-image'); img.alt = c.name; img.src = url;
    try { await img.decode(); } catch { throw Error(c.w.invalid); }
    if (!c.current()) return;
    let vectorZoomBase;
    const fit = () => {
      vectorZoomBase = undefined;
      img.style.maxWidth = '100%'; img.style.width = vector ? '100%' : '';
    };
    if (vector) fit(); // A chart with only a viewBox should fill the preview, not use the browser's default image width.
    c.body.append(img);
    const zoom = factor => {
      const width = img.getBoundingClientRect().width;
      // Manual zoom keeps its pixel width on resize. Keep its limit stable
      // too, so narrowing the window cannot turn a zoom-in into a zoom-out.
      if (vector) vectorZoomBase ??= width;
      const max = 4 * Math.max(img.naturalWidth, vectorZoomBase ?? 0);
      img.style.maxWidth = 'none';
      img.style.width = `${Math.max(1, Math.min(max, width * factor))}px`;
    };
    c.button(c.toolbar, c.w.zoomOut, () => zoom(1/1.25));
    c.button(c.toolbar, c.w.fit, fit);
    c.button(c.toolbar, c.w.zoomIn, () => zoom(1.25));
  }
  registry.register('image', {accept: name => /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name), limit:16*1024*1024, render:renderImage});
  registry.register('svg-image', {accept: name => /\.svg$/i.test(name), limit:2*1024*1024, render:renderImage});
  // Parse in an inert template, then copy only document content into a new tree.
  // Never mount attachment markup, CSS, IDs, classes or resource URLs in the app.
  const readingTags = new Set('div section article p h1 h2 h3 h4 h5 h6 span strong b em i small mark u s del ins sub sup abbr bdi bdo q cite blockquote pre code samp kbd ol ul li dl dt dd table caption thead tbody tfoot tr th td figure figcaption details summary br wbr hr time a'.split(' '));
  const readingGroups = new Set('main header footer aside nav address hgroup picture center'.split(' '));
  // A BOM is authoritative. For HTML only, also honor an early charset from
  // the file itself (e.g. Chinese spreadsheet exports); never guess by locale.
  function decodeText(bytes, html) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
    const utf8BOM = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    if (html && !utf8BOM) {
      const prefix = document.createElement('template');
      prefix.innerHTML = String.fromCharCode(...bytes.subarray(0,1024));
      for (const meta of prefix.content.querySelectorAll('meta')) {
        const pragma = meta.getAttribute('http-equiv')?.trim().toLowerCase() === 'content-type';
        const label = meta.getAttribute('charset') ?? (pragma && /(?:^|;)\s*charset\s*=\s*["']?([^;\s"']+)/i.exec(meta.content)?.[1]);
        if (!label) continue;
        try {
          const decoder = new TextDecoder(label.trim().toLowerCase() === 'x-user-defined' ? 'windows-1252' : label);
          // UTF-16 declared in ASCII markup is treated as UTF-8 by web browsers.
          if (decoder.encoding.startsWith('utf-16')) break;
          return decoder.decode(bytes);
        } catch { /* Unknown label: try the next declaration, then UTF-8. */ }
      }
    }
    return new TextDecoder().decode(bytes);
  }
  function staticHtml(c, text) {
    const input = document.createElement('template'); input.innerHTML = text;
    const view = c.element('article', 'artifact-preview-markdown artifact-preview-html');
    // Budget the inert tree first, before creating a second DOM or chart URLs.
    let nodes = 0, images = 0;
    const walker = document.createTreeWalker(input.content, NodeFilter.SHOW_ALL);
    for (let n; (n = walker.nextNode());) {
      if (n.localName === 'svg' || (n.localName === 'img' && /^data:/i.test(n.getAttribute('src') || ''))) images++;
      if (++nodes > 30000 || images > 256) {
        view.append(c.element('p','artifact-preview-status',c.w.htmlComplex)); return view;
      }
    }
    function append(parent, src) {
      if (src.nodeType === Node.TEXT_NODE) { parent.append(document.createTextNode(src.data)); return; }
      if (src.nodeType !== Node.ELEMENT_NODE || src.hasAttribute('hidden')) return;
      const tag = src.localName, html = src.namespaceURI === 'http://www.w3.org/1999/xhtml';
      if ((tag === 'svg' && src.namespaceURI === 'http://www.w3.org/2000/svg') || (html && tag === 'img')) {
        const alt = tag === 'svg' ? src.querySelector('title')?.textContent || '' : src.getAttribute('alt') || '';
        let blob;
        if (tag === 'svg') { // As with standalone SVG, use inert image decoding, never live vector markup.
          blob = new Blob([new XMLSerializer().serializeToString(src)], {type:'image/svg+xml'});
        } else {
          const embedded = /^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,([a-z\d+/=\s]+)$/i.exec(src.getAttribute('src') || '');
          if (embedded) try {
            const data = Uint8Array.from(atob(embedded[2]), ch => ch.charCodeAt(0));
            blob = new Blob([data], {type:'image/' + embedded[1].toLowerCase()});
          } catch { /* Keep the accessible description when an embedded image is invalid. */ }
        }
        if (!blob) { if (alt) parent.append(document.createTextNode(alt)); return; }
        const image = c.element('img'); image.alt = alt;
        const url = URL.createObjectURL(blob); c.cleanup(() => URL.revokeObjectURL(url));
        image.src = url; parent.append(image); return;
      }
      if (!html) return;
      // Spreadsheet exports and component-based reports often wrap ordinary
      // values in these tags. Keep visible children, never instantiate the wrapper.
      if (tag === 'data' || tag === 'font' || tag.includes('-')) {
        for (const child of src.childNodes) append(parent,child);
        return;
      }
      if (!readingTags.has(tag) && !readingGroups.has(tag)) return;
      const el = document.createElement(readingGroups.has(tag) ? 'div' : tag);
      if (['ltr','rtl','auto'].includes(src.getAttribute('dir'))) el.dir = src.getAttribute('dir');
      if (tag === 'th' || tag === 'td') { el.colSpan = src.colSpan; el.rowSpan = src.rowSpan; if (tag === 'th') el.scope = src.scope; }
      if (tag === 'ol') { if (src.hasAttribute('start')) el.start = src.start; el.reversed = src.reversed; }
      if (tag === 'li' && src.hasAttribute('value')) el.value = src.value;
      if (tag === 'details') el.open = src.open;
      if (tag === 'a') {
        const href = src.getAttribute('href') || '';
        if (/^https?:\/\//i.test(href)) { el.href = href; el.target = '_blank'; el.rel = 'noopener noreferrer'; }
      }
      parent.append(el);
      for (const child of src.childNodes) append(el,child);
    }
    for (const node of input.content.childNodes) append(view,node);
    if (!view.textContent.trim() && !view.querySelector('img,hr')) {
      view.replaceChildren(c.element('p','artifact-preview-status',c.w.htmlEmpty));
    }
    return view;
  }
  registry.register('text', {
    accept: name => /\.(txt|md|markdown|csv|tsv|json|jsonl|yaml|yml|xml|log|js|mjs|cjs|ts|tsx|jsx|css|html?|py|sh|bash|zsh|sql|rs|go|java|c|h|cpp|toml|ini|cfg)$/i.test(name) || /^(license|readme|dockerfile|makefile)$/i.test(name), limit:2*1024*1024,
    async render(c) {
      const bytes = new Uint8Array(await c.blob.arrayBuffer());
      if (!c.current()) return;
      const html = /\.html?$/i.test(c.name);
      const text = decodeText(bytes, html); if (text.includes('\0')) throw Error(c.w.invalid);
      const pre = c.element('pre', 'artifact-preview-text', text); c.body.append(pre);
      const search = c.element('input'); search.type = 'search'; search.placeholder = c.w.search; search.setAttribute('aria-label', c.w.search); c.toolbar.append(search);
      let index = -1;
      const find = () => {
        if (!search.value) { index = -1; pre.textContent = text; return; }
        // Case conversion can expand characters (e.g. İ → i + combining dot).
        // Match the original text so indices always refer to original code units.
        const query = search.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(query, 'giu');
        // Unicode regex engines round a position inside a surrogate pair
        // back to its start. Advance one complete code point between matches.
        pattern.lastIndex = index < 0 ? 0 : index + (text.codePointAt(index) > 0xffff ? 2 : 1);
        let match = pattern.exec(text);
        if (!match) { pattern.lastIndex = 0; match = pattern.exec(text); }
        index = match?.index ?? -1;
        pre.replaceChildren(); if (!match) { pre.textContent = text; return; }
        pre.append(document.createTextNode(text.slice(0,index)));
        const mark = c.element('mark', '', match[0]); pre.append(mark, document.createTextNode(text.slice(index+match[0].length))); mark.scrollIntoView({block:'center'});
      };
      search.addEventListener('input', () => {index=-1; find();}); search.addEventListener('keydown', e => {if(e.key==='Enter'){e.preventDefault();find();}});
      const copy = c.button(c.toolbar, c.w.copy, async () => { await navigator.clipboard.writeText(text); copy.textContent = c.w.copied; });
      let rendered;
      if (html) rendered = staticHtml(c, text);
      else if (/\.(md|markdown)$/i.test(c.name) && globalThis.marked && globalThis.DOMPurify) {
        rendered = c.element('article', 'artifact-preview-markdown');
        rendered.innerHTML = DOMPurify.sanitize(marked.parse(text), {FORBID_TAGS:['img','svg','style','iframe','object','embed','form','input','video','audio'], FORBID_ATTR:['style','id','name']});
        for (const a of rendered.querySelectorAll('a')) {
          if (!/^https?:\/\//i.test(a.getAttribute('href') || '')) a.removeAttribute('href');
          else { a.target='_blank'; a.rel='noopener noreferrer'; }
        }
      }
      if (rendered) {
        c.body.append(rendered);
        const hint = html ? c.element('span','artifact-preview-hint',c.w.htmlHint) : null;
        if (hint) c.toolbar.append(hint);
        const scrollTop = [0,0];
        const setSource = source => {
          rendered.hidden = source; pre.hidden = search.hidden = !source;
          if (html) { hint.hidden = source; copy.hidden = !source; }
          toggle.textContent = toggle.title = source ? (html ? c.w.webPreview : c.w.reading) : (html ? c.w.htmlSource : c.w.source);
        };
        const toggle = c.button(c.toolbar, '', () => {
          const next = pre.hidden; scrollTop[Number(!next)] = c.body.scrollTop;
          setSource(next); c.body.scrollTop = scrollTop[Number(next)];
        });
        setSource(false);
      }
    }
  });
  registry.register('pdf', {
    accept: name => /\.pdf$/i.test(name), limit:24*1024*1024,
    async render(c) {
      const base = new URL(c.pdfBase, location.href);
      const pdfjs = await import(new URL('pdf.min.mjs',base).href);
      if (!c.current()) return;
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs',base).href;
      const task = pdfjs.getDocument({data:new Uint8Array(await c.blob.arrayBuffer()),
        cMapUrl:new URL('cmaps/',base).href,cMapPacked:true,standardFontDataUrl:new URL('standard_fonts/',base).href,
        wasmUrl:new URL('wasm/',base).href,iccUrl:new URL('iccs/',base).href,isEvalSupported:false});
      c.cleanup(() => {void task.destroy().catch(() => {});});
      const pdf = await task.promise; if (!c.current()) return;
      const canvas = c.element('canvas', 'artifact-preview-pdf'); canvas.setAttribute('aria-label',c.name); c.body.append(canvas);
      let pageNo = 1, zoom = 1, renderTask = null, serial = Promise.resolve(), revision = 0, displayedPage = 0;
      const label = c.element('span'); c.toolbar.append(label);
      const paint = () => {
        const rev = ++revision; renderTask?.cancel();
        serial = serial.catch(() => {}).then(async () => {
          if (!c.current() || rev !== revision) return;
          const targetPage = pageNo;
          const page = await pdf.getPage(targetPage); if (!c.current() || rev !== revision) return;
          const original = page.getViewport({scale:1});
          const style = getComputedStyle(c.body);
          const available = c.body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          const scale = Math.min(1.6, Math.max(1, available)/original.width)*zoom;
          const view = page.getViewport({scale});
          const ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(12000000/(view.width*view.height)));
          canvas.width = Math.ceil(view.width*ratio); canvas.height = Math.ceil(view.height*ratio);
          canvas.style.width = `${view.width}px`; canvas.style.height = `${view.height}px`;
          label.textContent = `${targetPage} / ${pdf.numPages}`;
          renderTask = page.render({canvasContext:canvas.getContext('2d'),viewport:view,transform:[ratio,0,0,ratio,0,0]});
          await renderTask.promise; renderTask=null; page.cleanup();
          // New pages start at the beginning; zoom and viewport resizing keep
          // the reader's position on the same page.
          if (c.current() && rev === revision && displayedPage !== targetPage) {
            c.body.scrollTop = 0; c.body.scrollLeft = 0; displayedPage = targetPage;
          }
        }); return serial;
      };
      c.cleanup(() => { revision++; renderTask?.cancel(); });
      c.button(c.toolbar,c.w.prev,() => {pageNo=Math.max(1,pageNo-1); return paint();});
      c.button(c.toolbar,c.w.next,() => {pageNo=Math.min(pdf.numPages,pageNo+1); return paint();});
      c.button(c.toolbar,c.w.zoomOut,() => {zoom=Math.max(.5,zoom/1.25); return paint();});
      c.button(c.toolbar,c.w.zoomIn,() => {zoom=Math.min(2,zoom*1.25); return paint();});
      let lastWidth = c.body.clientWidth;
      const resize = new ResizeObserver(() => {
        const width = c.body.clientWidth;
        if (width === lastWidth || !c.current()) return;
        lastWidth = width; void paint().catch(() => {});
      });
      resize.observe(c.body); c.cleanup(() => resize.disconnect());
      await paint().catch(e => { if (e.name !== 'RenderingCancelledException') throw e; });
    }
  });
})();
