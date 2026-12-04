// Compact projection of explicit coordinator reviews, never a second source of acceptance.
// The subject and identity of a version are project conventions, not host policy.
const subjectPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/+~-]{0,95}$/;
export const resultKey = {type:'string',minLength:1,maxLength:64,pattern:subjectPattern.source};
export const resultVersion = {type:'string',minLength:1,maxLength:96,pattern:versionPattern.source};
const pageSize = 12;
function identifier(value, re, label) {
  if (typeof value !== 'string' || !re.test(value) || value.trim() !== value) throw Error('无效字段：' + label);
  return value;
}
export function reviewedResult(value, decision) {
  if (value === undefined) return {};
  if (decision !== 'accepted') throw Error('只有通过的验收才能登记结果索引');
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['key','version','evidence','replaces'].includes(k))) throw Error('无效字段：result');
  const key = identifier(value.key, subjectPattern, 'result.key');
  const version = identifier(value.version, versionPattern, 'result.version');
  if (typeof value.evidence !== 'string' || value.evidence.length > 420 || !value.evidence.trim() || value.evidence.includes('\0'))
    throw Error('result.evidence 必须指明独立核对过的原始证据位置（1–420 字符）');
  const result = {key, version, evidence:value.evidence.trim()};
  if (Object.hasOwn(value, 'replaces')) {
    result.replaces = value.replaces === null ? null : identifier(value.replaces, versionPattern, 'result.replaces');
    if (result.replaces === version) throw Error('替换当前结论需要不同的已核验版本');
  }
  return {result};
}
export function ensureResultIndex(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS work_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, owner TEXT NOT NULL, name TEXT NOT NULL,
    subject TEXT NOT NULL, version TEXT NOT NULL, current INTEGER NOT NULL CHECK(current IN (0,1)), data TEXT NOT NULL,
    UNIQUE(project,owner,subject,version));
    CREATE UNIQUE INDEX IF NOT EXISTS work_results_current ON work_results(project,owner,subject) WHERE current=1;
    CREATE INDEX IF NOT EXISTS work_results_page ON work_results(project,owner,id);
    CREATE INDEX IF NOT EXISTS work_results_source ON work_results(project,owner,name);
    CREATE TRIGGER IF NOT EXISTS remove_work_results AFTER DELETE ON work BEGIN
      DELETE FROM work_results WHERE project=OLD.project AND owner=OLD.owner AND name=OLD.name;
    END;`);
}
// Called only for a new review, inside the SAME SQLite transaction as review,
// round archival, and settlement. Replaying an old review cannot re-promote it.
export function indexAcceptedReview(db, scope, step, attempt, round) {
  const {review, reviewedAt} = attempt, r = review.result;
  if (!r) return;
  const [project,owner,work] = scope, binding = [project,owner,r.key];
  if (db.prepare('SELECT 1 FROM work_results WHERE project=? AND owner=? AND subject=? AND version=?').get(...binding,r.version))
    throw Error('该主题和版本已有验收结果，不能覆盖；请核对原记录或不登记索引');
  const promote = Object.hasOwn(r, 'replaces');
  if (promote) {
    const old = db.prepare('SELECT version FROM work_results WHERE project=? AND owner=? AND subject=? AND current=1').get(...binding);
    if ((old?.version ?? null) !== r.replaces) throw Error('当前结论版本已变化，请重新查询后独立核对；本次验收未登记');
    if (old) db.prepare('UPDATE work_results SET current=0 WHERE project=? AND owner=? AND subject=? AND current=1').run(...binding);
  }
  const source = {work,step,attempt:attempt.id, ...(round !== undefined ? {round} : {}),
    ...(attempt.taskId ? {taskId:attempt.taskId} : {}), ...(review.taskRevision !== undefined ? {taskRevision:review.taskRevision} : {})};
  const exceptions = review.unresolved?.filter(i => i.disposition === 'accepted_exception').map(({issue,reason}) => ({issue,reason}));
  const data = {conclusion:review.reason, evidence:r.evidence, reviewedAt, source,
    ...(attempt.localReceipt?.packet ? {packet:attempt.localReceipt.packet} : {}),
    ...(review.roundResult ? {roundResult:review.roundResult} : {}), ...(exceptions?.length ? {exceptions} : {})};
  db.prepare('INSERT INTO work_results(project,owner,name,subject,version,current,data) VALUES(?,?,?,?,?,?,?)')
    .run(project,owner,work,r.key,r.version,Number(promote),JSON.stringify(data));
}
export function queryResult(db, project, owner, args) {
  if (Object.keys(args).some(k => !['key','version','before'].includes(k))) throw Error('仅支持当前协调对话自己的结果索引');
  if (args.key === undefined) {
    if (args.version !== undefined) throw Error('精确版本查询必须指定 key');
    const before = args.before ?? Number.MAX_SAFE_INTEGER;
    if (args.before === null || !Number.isSafeInteger(before) || before < 1) throw Error('无效的结果列表游标');
    const rows = db?.prepare(`SELECT id,subject AS key,version,current FROM work_results
      WHERE project=? AND owner=? AND id<? ORDER BY id DESC LIMIT ?`).all(project,owner,before,pageSize+1) ?? [];
    return {results:rows.slice(0,pageSize).map(({key,version,current}) => ({key,version,current:!!current})),
      ...(rows.length>pageSize ? {before:rows[pageSize-1].id} : {})};
  }
  if (args.before !== undefined) throw Error('before 仅用于结果列表');
  const key = identifier(args.key,subjectPattern,'key'), binding = [project,owner,key];
  const version = args.version === undefined ? undefined : identifier(args.version,versionPattern,'version');
  const row = version === undefined
    ? db?.prepare('SELECT version,current,data FROM work_results WHERE project=? AND owner=? AND subject=? AND current=1').get(...binding)
    : db?.prepare('SELECT version,current,data FROM work_results WHERE project=? AND owner=? AND subject=? AND version=?').get(...binding,version);
  if (!row) return {state:'not_found',key,...(args.version !== undefined ? {version:args.version} : {})};
  return {state:'accepted',key,version:row.version,current:!!row.current,...JSON.parse(row.data)};
}
