const { spawnSync } = require('node:child_process');

// The stage names in package.json describe the standalone commands. Only this
// gate substitutes their build-free bodies, after its own build succeeds.
const npmStages = {
  'npm run typecheck:web': ['typecheck:web'],
  'npm test': ['test:main', 'test:architecture:built'],
  'npm run test:http': ['test:http'],
  'npm run test:scheduled-tasks': ['test:scheduled-tasks:built'],
  'npm run test:project-continuation': ['test:project-continuation:built'],
  'npm run test:network': ['test:network:built'],
  'npm run test:multi-machine': ['test:multi-machine:built'],
  'npm run test:desktop-control': ['test:desktop-control'],
};

function run(stages, npmCli, spawn = spawnSync) {
  if (!npmCli) throw new Error('Run the core gate with npm run check:core');
  const npm = name => [npmCli, 'run', name];
  const commands = [npm('build'), ...stages.flatMap(stage => {
    if (Object.hasOwn(npmStages, stage)) return npmStages[stage].map(npm);
    if (stage.startsWith('node --test ')) return [stage.slice(5).split(' ')];
    throw new Error(`Unknown core stage: ${stage}`);
  })];

  for (const args of commands) {
    // Invoke npm's JS entry point rather than a platform-specific npm launcher.
    // Node 24's test runner handles the literal file globs without a shell.
    const result = spawn(process.execPath, args, { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.signal) {
      console.error(`Core stage stopped by ${result.signal}: ${args.join(' ')}`);
      return 1;
    }
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2), process.env.npm_execpath);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { run };
