/** Logged by src/server.js once its first lifecycle pass has ended. */
const LINE = 'startup work finished';

/**
 * Resolves with the started API once its start-up work has ended. Until then
 * the API still commits offers, money rows and notices in the background, so a
 * test that compares rows or needs one of those would race it.
 */
export async function afterStartup(instance) {
  const { child, output } = instance;
  for (let n = 0; n < 800; n++) {
    if (output().includes(LINE)) return instance;
    if (child.exitCode !== null) throw new Error(`API exited during its start-up work:\n${output()}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  child.kill('SIGTERM');
  throw new Error(`API did not finish its start-up work:\n${output()}`);
}
