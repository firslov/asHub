import { toast } from "./toast.js";
import { t, lang } from "./i18n.js";

const downloads = new WeakSet();
const pending = new WeakSet();

// Resolve against the message's conversation, including background tabs.
export function artifactLink(href, base, fromSession = false) {
  const url = new URL(href, base);
  if (url.origin !== location.origin) return null;
  const relative = href.trim().split(/[?#]/)[0];
  // In a message, “index.html” names a workspace file; explicit conversation
  // routes such as /abcd/index.html must still navigate to that conversation.
  if (/^\/[0-9a-f]{4,32}\/(?:index\.html)?$/.test(url.pathname) &&
      !(fromSession && /^(?:\.\/)*index\.html$/.test(relative))) return null;
  const match = url.pathname.match(/^\/([0-9a-f]{4,32})\/(.+)$/);
  if (match?.[2] === 'artifacts' && url.searchParams.has('path')) return url;
  // URL resolution removes ../ before route matching. Keep relative file
  // paths intact so the server, not navigation, checks directory boundaries.
  const owner = new URL(base).pathname.match(/^\/([0-9a-f]{4,32})(?:\/|$)/);
  if (owner && relative && !/^(?:[a-z][a-z0-9+.-]*:|[/\\])/i.test(relative)) {
    const result = new URL('/' + owner[1] + '/artifacts', location.origin);
    result.searchParams.set('path', decodeURIComponent(relative));
    return result;
  }
  if (!match || match[2] === 'index.html') return null;
  if (match[2] === 'artifacts') return url;
  if (!/\.[^/]+$/.test(match[2])) return null;
  const result = new URL('/' + match[1] + '/artifacts', location.origin);
  result.searchParams.set('path', decodeURIComponent(match[2]));
  return result;
}

export function previewArtifact(url) {
  const requested = url.searchParams.get('path') || '';
  const session = url.pathname.split('/')[1];
  return globalThis.AsHubFilePreview.open({url:url.href, name:requested.split(/[\\/]/).pop() || 'File', lang:lang.peek(), pdfBase:'/vendor/pdfjs/',
    openExternal:window.electronAPI?.openExternal ? href => window.electronAPI.openExternal(href) : undefined,
    nativeAction:window.electronAPI?.fileAction ? action => window.electronAPI.fileAction({session, path:requested, action}) : undefined,
    canOpenNative:window.electronAPI?.fileAction ? () => window.electronAPI.fileAction({session, path:requested, action:'canOpen'}) : undefined});
}

async function downloadArtifact(a, url) {
  if (pending.has(a)) return;
  pending.add(a);
  try {
    const response = await fetch(url.href, { method: 'HEAD' });
    if (!response.ok || !response.headers.get('Content-Disposition')?.startsWith('attachment;')) throw new Error(String(response.status));
    const link = document.createElement('a');
    link.href = url.href;
    link.download = (url.searchParams.get('path') || '').split('/').pop() || 'download';
    // Even if the file disappears after HEAD, never replace the conversation.
    link.target = '_blank'; link.rel = 'noopener';
    downloads.add(link); document.body.append(link); link.click(); link.remove();
  } catch { toast(t('files.downloadFailed'), { type: 'error' }); }
  finally { pending.delete(a); }
}

const handleLink = (ev) => {
  const middle = ev.type === 'auxclick';
  if (middle && ev.button !== 1) return;
  // Ordinary workspace Markdown images predate the optional display plugin.
  // Reuse the same authorized file preview as result links, without navigating.
  const image = ev.target.matches?.('.agent-reply img') ? ev.target : null;
  if (!middle && image && !ev.defaultPrevented && !image.closest('a, .image-resource') && globalThis.AsHubFilePreview) {
    try {
      const sid = image.closest('session-view')?.getAttribute('session-id');
      const file = artifactLink(image.getAttribute('src') || '', sid ? location.origin + '/' + sid + '/' : location.href);
      if (file) { ev.preventDefault(); void previewArtifact(file); }
    } catch { /* Invalid image paths remain subject to the existing server checks. */ }
    return;
  }
  const a = ev.target.closest?.("a");
  if (!a) return;
  if (ev.defaultPrevented || downloads.has(a)) return;
  const href = a.getAttribute("href");
  if (!href || href.startsWith("#") || href.startsWith("javascript:")) return;

  let isExternal = false;
  try {
    const sid = a.closest('session-view')?.getAttribute('session-id');
    // A native middle-click would resolve a relative file against the shell URL,
    // not against the message owner. Leave non-message links to the browser.
    if (middle && !sid) return;
    const base = sid ? location.origin + '/' + sid + '/' : location.href;
    const file = artifactLink(href, base, !!sid);
    if (file) { ev.preventDefault(); void (globalThis.AsHubFilePreview ? previewArtifact(file) : downloadArtifact(a, file)); return; }
    if (middle) return;
    const u = new URL(href, base);
    isExternal = u.origin !== location.origin;
  } catch {
    // Malformed workspace URLs must not strand the app on an error page.
    ev.preventDefault(); toast(t('files.downloadFailed'), { type: 'error' });
    return;
  }

  if (!isExternal) return;

  ev.preventDefault();
  if (window.electronAPI?.openExternal) {
    window.electronAPI.openExternal(href).catch(() => {});
  } else {
    window.open(href, "_blank", "noopener,noreferrer");
  }
};
document.addEventListener('click', handleLink);
document.addEventListener('auxclick', handleLink);

// The bounded legacy image remains reachable without a pointing device.
document.addEventListener('keydown', ev => {
  const image = ev.target.matches?.('.agent-reply img[role="button"]') ? ev.target : null;
  if (!ev.defaultPrevented && image && !image.closest('a, .image-resource') && (ev.key === 'Enter' || ev.key === ' ')) {
    ev.preventDefault(); image.click();
  }
});
