import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

// These are capabilities a profile can narrow, not new permissions. The bridge
// still resolves their trusted implementations and dispatches through the parent.
export const CUSTOM_SUBAGENT_TOOLS: readonly string[] = Object.freeze(['read_file', 'grep', 'glob', 'ls', 'write_file', 'edit_file']);
const allowed = new Set<string>(CUSTOM_SUBAGENT_TOOLS);
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u;
const MAX_PROFILES = 24;
const MAX_BYTES = 2 * 1024 * 1024;

export interface CustomSubagentProfile {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  tools: string[];
  maxIterations: number;
  budgetTokens: number;
}
interface WriteGrant { root: string; identity: string; paths: string[] }
type StoredProfile = CustomSubagentProfile & { generated?: true; writeGrant?: WriteGrant };
type ProfileOperation = { save: unknown } | { remove: unknown } | { revoke: unknown };
interface Snapshot { revision: string; profiles: StoredProfile[] }

export class CustomSubagentError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new CustomSubagentError('Expected a profile object');
  return input as Record<string, unknown>;
}
function text(input: unknown, max: number, optional = false) {
  if (typeof input !== 'string' || input.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(input) || (!optional && !input.trim())) throw new CustomSubagentError('Invalid profile text');
  return input.trim();
}
function count(input: unknown, min: number, max: number) {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) throw new CustomSubagentError('Invalid profile budget');
  return input;
}
export const customSubagentNameKey = (name: string) => name.normalize('NFKC').trim().toLowerCase();

export function validateCustomSubagentProfile(input: unknown): CustomSubagentProfile {
  const data = record(input);
  if (Object.keys(data).some(key => !['id', 'name', 'description', 'systemPrompt', 'tools', 'maxIterations', 'budgetTokens'].includes(key))) throw new CustomSubagentError('Unknown profile field');
  const { id, tools } = data;
  if (typeof id !== 'string' || !uuid.test(id)) throw new CustomSubagentError('Invalid profile ID');
  const name = text(data.name, 60);
  if (/[\r\n\t\u202a-\u202e\u2066-\u2069]/u.test(name)) throw new CustomSubagentError('Invalid profile name');
  if (!Array.isArray(tools) || tools.length > allowed.size || !Array.from(tools).every(t => typeof t === 'string' && allowed.has(t)) || new Set(tools).size !== tools.length) throw new CustomSubagentError('Select only supported tools');
  return { id, name, description: text(data.description ?? '', 300, true), systemPrompt: text(data.systemPrompt, 12_000),
    tools: CUSTOM_SUBAGENT_TOOLS.filter(tool => tools.includes(tool)), maxIterations: count(data.maxIterations, 1, 60), budgetTokens: count(data.budgetTokens, 256, 64_000) };
}

function writePaths(input: unknown): string[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 12 || new Set(input).size !== input.length ||
      !Array.from(input).every(file => typeof file === 'string' && file.length <= 300 && file.split('/').every(part =>
        /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_. -]*$/u.test(part) && !/[ .]$/u.test(part) &&
        !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part))))
    throw new CustomSubagentError('Use up to 12 exact project-relative file paths without wildcards or hidden components');
  return [...input];
}

function directory(cwd: string) {
  if (!path.isAbsolute(cwd)) throw new CustomSubagentError('Set the project root before granting writes');
  const root = fs.realpathSync(cwd), stat = fs.statSync(root, { bigint: true });
  if (!stat.isDirectory()) throw new CustomSubagentError('Set a valid project root before granting writes');
  return { root, identity: `${stat.dev}:${stat.ino}` };
}

/** Match an exact spelling, checking aliases, special files and linked parents. */
function validateTarget(root: string, file: string, privateDir: string): string {
  const target = path.join(root, ...file.split('/'));
  const relative = path.relative(fs.realpathSync(privateDir), target);
  if (!relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)))
    throw new CustomSubagentError('Host settings cannot be preapproved');
  const components = file.split('/');
  let cursor = root;
  for (const [i, part] of components.entries()) {
    cursor = path.join(cursor, part);
    const last = i === components.length - 1;
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat && last) return target;
    if (!stat || stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) || fs.realpathSync(cursor) !== cursor)
      throw new CustomSubagentError('Preapproved paths need existing unlinked parent folders and ordinary files');
  }
  return target;
}

export function prepareCustomWriteGrant(paths: unknown, cwd: string, privateDir: string): WriteGrant {
  const grant = { ...directory(cwd), paths: writePaths(paths) };
  for (const file of grant.paths) validateTarget(grant.root, file, privateDir);
  return grant;
}

export function customWriteTargetAllowed(grant: WriteGrant, cwd: string, target: string, privateDir: string): boolean {
  try {
    const live = directory(cwd);
    if (live.root !== grant.root || live.identity !== grant.identity) return false;
    const file = path.relative(live.root, target).split(path.sep).join('/');
    return grant.paths.includes(file) && validateTarget(live.root, file, privateDir) === target;
  } catch { return false; }
}

/** No user path, id or prompt is stored in project lists or regular settings. */
export class CustomSubagentStore {
  constructor(private folder: string) {}

  private file(projectId: string) { return path.join(this.folder, createHash('sha256').update(projectId).digest('hex') + '.json'); }

  read(projectId: string): Snapshot {
    const file = this.file(projectId);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_BYTES) throw Error('Invalid profile file');
      const data = record(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (typeof data.revision !== 'string' || !uuid.test(data.revision) || !Array.isArray(data.profiles) || data.profiles.length > MAX_PROFILES) throw Error('Invalid profile file');
      const profiles: StoredProfile[] = data.profiles.map(raw => {
        const { generated, writeGrant, ...fields } = record(raw);
        if (generated !== undefined && generated !== true) throw Error('Invalid role provenance');
        const profile: StoredProfile = { ...validateCustomSubagentProfile(fields), ...(generated ? { generated: true as const } : {}) };
        if (writeGrant !== undefined) {
          const { root, identity, paths } = record(writeGrant);
          if (!generated || !profile.tools.some(t => t === 'write_file' || t === 'edit_file') || typeof root !== 'string' || !path.isAbsolute(root) ||
              typeof identity !== 'string' || !/^\d+:\d+$/u.test(identity)) throw Error('Invalid preapproved write grant');
          profile.writeGrant = { root, identity, paths: writePaths(paths) };
        }
        return profile;
      });
      if (new Set(profiles.map(p => p.id)).size !== profiles.length || new Set(profiles.map(p => customSubagentNameKey(p.name))).size !== profiles.length) throw Error('Duplicate roles');
      return { revision: data.revision, profiles };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 'empty', profiles: [] };
      throw new CustomSubagentError('Custom subagent settings could not be read', 503);
    }
  }

  /** Preview a new role without writing anything. The commit is valid only for
   * this exact normalized draft and the catalog revision seen by the user. */
  prepareGenerated(projectId: string, draft: unknown, grant?: WriteGrant) {
    const fields = record(draft);
    if (Object.hasOwn(fields, 'id')) throw new CustomSubagentError('Generated roles cannot replace existing roles');
    const { id: _previewId, ...normalized } = validateCustomSubagentProfile({ ...fields, id: randomUUID() });
    if (grant && !normalized.tools.some(t => t === 'write_file' || t === 'edit_file'))
      throw new CustomSubagentError('Select a file-write tool before requesting preapproved paths');
    const current = this.read(projectId);
    if (current.profiles.some(p => customSubagentNameKey(p.name) === customSubagentNameKey(normalized.name))) throw new CustomSubagentError('A custom subagent with that name already exists');
    if (current.profiles.length >= MAX_PROFILES) throw new CustomSubagentError('Maximum number of custom subagents reached');
    const writeGrant = grant && { ...grant, paths: [...grant.paths] };
    return { profile: Object.freeze({ ...normalized, tools: Object.freeze([...normalized.tools]) }),
      commit: () => this.apply(projectId, current.revision, { save: normalized }, true, writeGrant) };
  }

  mutate(projectId: string, revision: unknown, operation: ProfileOperation): Snapshot {
    return this.apply(projectId, revision, operation, false);
  }

  private apply(projectId: string, revision: unknown, operation: ProfileOperation, generated: boolean, writeGrant?: WriteGrant): Snapshot {
    if (typeof revision !== 'string' || (revision !== 'empty' && !uuid.test(revision))) throw new CustomSubagentError('Invalid profile revision');
    const current = this.read(projectId);
    if (current.revision !== revision) throw new CustomSubagentError('Custom subagents changed. Refresh before editing.', 409);
    const { profiles } = current;
    if ('save' in operation) {
      const entry = record(operation.save);
      const adding = !Object.hasOwn(entry, 'id');
      const profile = validateCustomSubagentProfile(adding ? { ...entry, id: randomUUID() } : entry);
      const at = profiles.findIndex(p => p.id === profile.id);
      if (!adding && at < 0) throw new CustomSubagentError('Profile no longer exists', 409);
      if (profiles.some(p => p.id !== profile.id && customSubagentNameKey(p.name) === customSubagentNameKey(profile.name))) throw new CustomSubagentError('A custom subagent with that name already exists');
      if (adding) {
        if (profiles.length >= MAX_PROFILES) throw new CustomSubagentError('Maximum number of custom subagents reached');
        profiles.push({ ...profile, ...(generated ? { generated: true } : {}), ...(writeGrant ? { writeGrant } : {}) });
      } else profiles[at] = { ...profile, ...(profiles[at]!.generated ? { generated: true as const } : {}) };
    } else {
      const id = 'revoke' in operation ? operation.revoke : operation.remove;
      if (typeof id !== 'string' || !uuid.test(id)) throw new CustomSubagentError('Invalid profile ID');
      const at = profiles.findIndex(p => p.id === id);
      if (at < 0) throw new CustomSubagentError('Profile no longer exists', 409);
      if ('revoke' in operation) {
        if (!profiles[at]!.writeGrant) throw new CustomSubagentError('Write grant no longer exists', 409);
        delete profiles[at]!.writeGrant;
      } else profiles.splice(at, 1);
    }
    const next = { revision: randomUUID(), profiles };
    const file = this.file(projectId), temporary = `${file}.${randomUUID()}.tmp`;
    const encoded = JSON.stringify(next);
    if (Buffer.byteLength(encoded) > MAX_BYTES) throw new CustomSubagentError('Custom subagent settings are too large');
    try {
      fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, encoded, { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temporary, file);
    } catch {
      try { fs.unlinkSync(temporary); } catch { /* already absent */ }
      throw new CustomSubagentError('Custom subagent settings could not be saved', 503);
    }
    return next;
  }
}
