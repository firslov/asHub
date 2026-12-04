// One-off read-only instrumentation for synthetic CI tests. Never shipped.
const fs = require('node:fs');
const path = require('node:path');
const file = path.basename(process.argv[1] || '');
if (/^(optional-integrations|provider-onboarding|compaction-kernel|regression-subagent-resume|regression-subagent-retry|openrouter-catalog-lifecycle|provider-request-body-refresh)\.(mjs|cjs)$/.test(file)) {
  const pty = require('node-pty');
  const original = pty.spawn;
  const started = Date.now();
  const sessions = [];
  pty.spawn = function(...args) {
    const terminal = original.apply(this, args), {pid} = terminal;
    const state = {pid, opened: Date.now(), stopped: null, exited: false}; sessions.push(state);
    terminal.onExit(() => { state.exited = true; });
    const kill = terminal.kill;
    terminal.kill = function(...signals) { state.stopped = Date.now(); return kill.apply(this, signals); };
    return terminal;
  };
  function sample(kind) {
    const pending = sessions.filter(s => !s.exited);
    const resources = {};
    for (const t of process.getActiveResourcesInfo()) resources[t] = (resources[t] || 0) + 1;
    const now = Date.now();
    const live = pending.slice(0, 4).map(s => {
      let name, status, sigign;
      try { const raw = fs.readFileSync(`/proc/${s.pid}/status`, 'utf8'); name = /^Name:\s*(.*)$/m.exec(raw)?.[1]; status = /^State:\s*(.*)$/m.exec(raw)?.[1]; sigign = /^SigIgn:\s*(.*)$/m.exec(raw)?.[1]; } catch { status='no-process'; }
      return {pid:s.pid,name,status,sigign,msSinceOpen:now-s.opened,msSinceKill:s.stopped==null?null:now-s.stopped};
    });
    fs.appendFileSync(process.env.ASHUB_DIAG_FILE, JSON.stringify({file,kind,worker:process.pid,age:now-started,spawned:sessions.length,pending:pending.length,live,resources})+'\n');
  }
  sample('start');
  setInterval(()=>sample('alive'), 8000).unref();
  process.on('exit', () => sample('exit'));
}
