const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const pluginConfig = 'examples/extensions/desktop-control/tsconfig.json';

function buildDesktopControl(project = projectRoot) {
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc', { paths: [project] }), '-p', pluginConfig], {
    cwd: project,
    stdio: 'inherit',
  });
}

if (require.main === module) {
  // Electron dev uses the bundled plugin on macOS, when present in the checkout.
  if (!process.argv.includes('--if-macos') || (process.platform === 'darwin' && fs.existsSync(path.join(projectRoot, pluginConfig)))) {
    buildDesktopControl();
  }
}
module.exports = { buildDesktopControl };
