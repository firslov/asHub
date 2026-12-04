// Install the same relative files the project plugin declares for publication.
// Never copy its development node_modules or assume its entry is a standalone script.
const fs = require('node:fs');
const path = require('node:path');
const projectSource = path.resolve(__dirname, '../examples/extensions/project-management');
function projectPackageFiles(source = projectSource) {
  const files = {};
  function visit(name) {
    const file = path.join(source, name);
    if (fs.statSync(file).isDirectory()) {
      for (const child of fs.readdirSync(file)) visit(`${name}/${child}`);
    } else files[name] = { data: fs.readFileSync(file) };
  }
  for (const name of ['package.json', ...JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).files]) visit(name);
  return files;
}
function installProjectFixture(destination, source) {
  for (const [name, { data }] of Object.entries(projectPackageFiles(source))) {
    const file = path.join(destination, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
}
module.exports = { installProjectFixture, projectPackageFiles };
