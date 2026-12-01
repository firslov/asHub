// Validate every kernel hunk before writing any file in its patch set.
const fs = require('node:fs'), path = require('node:path');
function apply(root = path.resolve(__dirname, '../node_modules/agent-sh'), spec, label) {
  const updates = spec.files.map(entry => {
    const file = path.join(root, entry.path); let source = fs.readFileSync(file, 'utf8'), changed = false;
    for (const {before, after, previous} of entry.hunks) {
      if (source.split(after).length === 2) continue;
      const from = previous && source.split(previous).length === 2 ? previous : before;
      if (source.split(from).length !== 2) throw Error(`Cannot apply ${label} patch to ${entry.path}; review the kernel update.`);
      source = source.replace(from, () => after); changed = true;
    }
    return changed ? {file, source} : null;
  }).filter(Boolean);
  return publishUpdates(updates, label);
}

// Publish a fully validated set of file replacements.
function publishUpdates(updates, label) {
  const staged = [], published = [], errors = [];
  try {
    // Prepare replacements and rollback copies on the target filesystem before
    // publishing anything. Each rename replaces one complete file, not a set.
    for (const update of updates) {
      const file = fs.realpathSync(update.file);
      const dir = fs.mkdtempSync(path.join(path.dirname(file), '.kernel-patch-'));
      const replacement = path.join(dir, 'replacement'), backup = path.join(dir, 'original');
      staged.push({file, dir, replacement, backup});
      fs.copyFileSync(file, backup);
      fs.writeFileSync(replacement, update.source);
      fs.chmodSync(replacement, fs.statSync(file).mode & 0o7777);
    }
    for (const entry of staged) {
      fs.renameSync(entry.replacement, entry.file);
      published.push(entry);
    }
  } catch (error) {
    errors.push(error);
    for (const entry of published.reverse()) {
      try {
        fs.renameSync(entry.backup, entry.file);
      } catch (cause) {
        entry.keepBackup = true;
        errors.push(new Error(`Cannot restore ${entry.file}; original retained at ${entry.backup}`, {cause}));
      }
    }
  } finally {
    const committed = errors.length === 0;
    for (const {dir, keepBackup} of staged) {
      if (keepBackup) continue;
      try {
        fs.rmSync(dir, {recursive: true, force: true, maxRetries: 2});
      } catch (cause) {
        const message = `Cannot clean up kernel patch staging at ${dir}: ${cause.message}`;
        // A cleanup error after commit does not invalidate the installed files.
        if (committed) console.warn(`Kernel patch ${label} applied. ${message}`);
        else errors.push(new Error(message, {cause}));
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, `Kernel patch ${label} failed: ${errors.map(error => error.message).join('; ')}`);
  return updates.length;
}
module.exports = {apply, publishUpdates};
