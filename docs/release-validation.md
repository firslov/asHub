# Release validation

The desktop application and the separately maintained remote website use the
same conversation contracts. Their release checks remain separate so website
sources do not need to be committed to the application repository.

## Desktop

`npm run check:core` runs the existing core regressions, architecture and host
contracts, HTTP integration, scheduled-task authorization/lifecycle, network
checks and the plugin runtime suite (`tests/plugins.mjs`). The project-plugin
fixtures install the files declared by the package, not just its session entry. `Core checks` runs it for pull requests and main, alongside desktop
architecture, queue and scheduled-task UI tests. Kernel compatibility continues
to run on macOS, Windows and Linux. The queue UI test always validates desktop
behavior; its remote section is skipped only when the website is absent from
a core-only checkout.

For a machine-checkable handoff, run `npm run check:core -- --receipt=core-result.json` in an isolated checkout, using a **new** path in an existing directory. The gate still displays full logs and stops at the first failure; the optional receipt records the run ID and each real stage as `passed`, `failed` or `not_run`, with timings for attempted stages. It publishes complete JSON without replacing another run, then prints the SHA-256 of those bytes. A process killed before publication has no confirmed receipt. A passing stage does not prove each test ran, and this receipt alone does not attest a source revision or authorize release. The [pinned evidence workflow](python-workflows.md#fixed-evidence-without-a-model) can check it without forwarding the full log.

`Release` waits for Core checks, Kernel compatibility and Windows compatibility.
All jobs check out one immutable source commit and apply the same validated
version-only package metadata. Only then can the tag job create the version
commit. Builds check out that exact resulting commit, not a mutable tag or main.
A concurrent main update causes the main push to fail rather than merging
untested changes. Release runs are serialized, including rebuilds of a version.

`Build verified artifacts` applies the same gates but never publishes. `Release
on tag` passes the tag's exact source commit to Release rather than implicitly
releasing newer main code.

The workflows enforce these dependencies internally. Repository branch-protection
settings can additionally require `Core checks` and `Kernel compatibility`; those
settings are not changed by this code.

### Desktop Control build

`npm run build` and `npm run typecheck` do not require the desktop-control
plugin sources. Use `npm run build:desktop-control` to compile that plugin
separately. The macOS pack hook still compiles the plugin and its native capture
helper for the standard release; Windows and Linux packaging skip both.

### Build without optional integrations

A normal `npm run build` includes every built-in integration present under
`src/builtin-plugins/`. To produce an unpacked Electron build without specific
integrations, set `ASHUB_EXCLUDE_INTEGRATIONS` to their comma-separated directory
names before invoking the build and pack command. For example, on macOS/Linux:

```sh
ASHUB_EXCLUDE_INTEGRATIONS=google-gemini,google-antigravity npm run build
ASHUB_EXCLUDE_INTEGRATIONS=google-gemini,google-antigravity npm run electron:pack -- --publish never
```

In Windows PowerShell, set `$env:ASHUB_EXCLUDE_INTEGRATIONS = 'google-gemini,google-antigravity'`
before the same npm commands, and remove it afterwards. The platform installer
commands (`electron:dist:mac`, `electron:dist:win`) also use this selection; pass
`-- --publish never` for local packaging. Use `npm run test:integration-build`
to exercise the build and patch toggles.

Integrations can also be omitted from the source checkout entirely. Integration
runtime assets belong under the integration's `assets/` directory; the build
copies only enabled integrations' assets into `dist/builtin-plugins/`. Kernel
patch descriptions belong in `kernel-patches/*.json` and are build inputs only.
The patch runner keeps local rollback data in `node_modules` so a subsequent
build can undo the optional changes, including after the source directory is
removed. For a `node_modules` from before rollback tracking was introduced,
run a build with the patch descriptions still present at least once, or start
with `npm ci` before packaging a checkout without them.

## Remote website

Prepare the latest remote sources in `remote/` alongside the application checkout.
Keep a **separate checkout of the desktop version users currently run**, with its
Node dependencies installed. Do not point the baseline at the candidate checkout.
Install the separate remote package dependencies and then run:

```sh
npm ci --prefix remote
npm run check:remote-release -- --baseline /path/to/released-asHub --ui
```

This builds the candidate, tests the shared presentation/replay contracts, remote
protocol and rendering regressions, and the gateway against both candidate and
released desktop source. All integration tasks use temporary fixture data and
mock bridges, not real accounts or model endpoints. The released-desktop test
checks the current gateway against the older desktop routes and permissions;
shared implementation files are required to match only the candidate checkout.

`--ui` includes desktop/remote queue interactions, Chromium layout and WebKit
mobile scrolling/detail/sidebar tests. Remote queue acceptance explicitly requires
the website fixture; a missing website fails validation rather than being skipped.
The test environment must have Electron and Playwright with WebKit available
(the existing WebKit scripts resolve `playwright`, including through `NODE_PATH`).
Missing runtimes or failed tests stop the command. Running without `--ui` is a
protocol-only diagnostic and does **not** complete browser acceptance.

The command never connects to the deployment server or publishes files. Deploy
only the validated remote source after the full command passes, and retain the
baseline version and candidate commit in the deployment record.

## Resume an existing release's COS upload

If the GitHub Release was published but its COS upload failed, run
**Sync release to COS** with its version, or push an operational tag
`cos-sync-vX.Y.Z-YYYYMMDDHHMMSS`. This task uses the original GitHub assets; it
does not rebuild installers or replace release tags/assets. It shares the
`ashub-release` concurrency group with publishing. To publish a different build,
use a new version instead of rerunning **Release** for an already published version.

Only the latest stable release can update the shared updater metadata. The 14
installer, blockmap and update-metadata assets must be present on GitHub. The
sync checks their size and SHA-256, compares existing same-version COS objects
before uploading, leaves matching objects in place, and stops on conflicts.
Each new upload is downloaded and checked again. Updater metadata is published
only after the payloads pass and the source release is rechecked. Missing
credentials or unverifiable objects fail the job; the workflow does not overwrite
conflicting same-version objects.
