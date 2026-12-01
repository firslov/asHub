# Website

The public site at https://ashub.aihao.world uses the same visual identity as the app: warm white, graphite and muted champagne. Static fonts and scripts are served locally.

## Files

- `index.html`: static preview, with working GitHub Releases download fallbacks
- `download.html`: the same page, used by the production mirror renderer
- `assets/site-20261108-0214.css` / `assets/site-20261008.js`: layout and progressive enhancements
- `assets/showcase-workspace-0211-{en,zh}.jpg`: v0.21.1 main UI in English and Chinese
- `assets/showcase-{dark,files}-0211.jpg`: v0.21.1 detail captures with isolated demo data
- `assets/brand-20261102.svg`: the application icon from `web/assets/brand/icon.svg`

Keep `index.html` and `download.html` identical. Use a new asset filename when replacing a cached production resource.

The [v0.22.0](https://github.com/firslov/asHub/releases/tag/v0.22.0) overview covers custom subagents, the macOS preview of Python workflows (per-run confirmation and sandboxed text-only role calls), project collaboration and the Work log, plus archive reading and management. Screenshots retain their original v0.21.1 labels. Download versions come from the live release payload, independently of the overview.

Mobile instructions use the Device Interconnect extension and a compatible gateway. Supported remote clients can read archived Agent conversation history only within authorized, existing shared directories. Restore and permanent deletion of archived conversations are presented as desktop Archive actions, not remote features. The phone graphic is a labeled HTML/CSS usage illustration, not a screenshot or a claim about real task results.

## Preview

From the repository root:

```sh
python3 -m http.server 8090 --directory website
# Open http://localhost:8090
```

Without release data, every download card links to GitHub Releases. On production, the mirror inserts this contract before `</head>`:

```js
window.__RELEASE__ = {
  version: 'X.Y.Z',
  assets: [{ name: 'package.dmg', os: 'mac', arch: 'arm64', ext: 'dmg', size: 123, url: 'https://example.com/package.dmg' }]
};
```

Platforms match **both OS and architecture**. Missing packages keep their Releases fallback; Intel never silently receives an ARM installer. Dynamic content is inserted using DOM text properties. Version and file metadata never become raw HTML.

## Recreate screenshots

Start the isolated showcase server for each language:

```sh
SHOWCASE_LANG=en node scripts/showcase-server.cjs
SHOWCASE_LANG=zh node scripts/showcase-server.cjs
```

Open the printed URL in a browser, choose the matching interface language, switch the sidebar to Projects, and capture the main conversation at 1440 × 1000. Save the English and Chinese captures separately. The server uses the current Hub and UI with demo messages, makes no model calls, and removes its temporary project on shutdown. Do not use personal conversations for public screenshots.

## Production deployment

The Ubuntu host serves the page through Nginx → the `mirror` service. The service code is outside this repository.

- HTML template: `/opt/ashub-mirror/download.html`
- Static assets: `/opt/ashub-mirror/site/assets/`
- Fonts: `/opt/ashub-mirror/site/fonts/`
- Nginx maps the public root to the service's `/download/` route

Back up the template and affected assets first. Upload new, versioned assets before atomically replacing `download.html`. The service reads the template per request, so no service restart or Nginx change is needed. Keep release injection, updater routes and download routing intact.

After deployment, verify the live page, all four platform links, loaded images and fonts, keyboard tabs, clipboard success/failure, and mobile overflow. Rollback consists of atomically restoring the backed-up template; old assets should remain available for cached pages.

The `#plugins` section lists Personal Assistant as bundled and disabled by default on fresh installations. Enable it in **Plugins → Local extensions**; no separate ZIP is needed. WeChat Bot is a separate agent-sh example. Desktop Control is bundled only on macOS.
