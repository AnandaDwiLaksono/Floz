import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const composeFile = fileURLToPath(new URL('../infra/docker-compose.yml', import.meta.url));

// Dependency ordering alone does not stop an already-running previous release.
/**
 * @param {{ projectName: string, envFile: string, waitTimeout?: number }} options
 * @param {(command: string, args: string[], options: import('node:child_process').SpawnSyncOptions) => { status: number | null, error?: { code?: string } }} execute
 */
export function deploy({ projectName, envFile, waitTimeout = 120 }, execute = spawnSync) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectName ?? '') || !envFile ||
      !Number.isInteger(waitTimeout) || waitTimeout < 60 || waitTimeout > 900) {
    throw new Error('Explicit project name, env file and wait timeout (60..900 seconds) required');
  }
  const prefix = ['compose', '--project-name', projectName, '--env-file', resolve(envFile), '-f', composeFile];
  const invoke = (args, timeout) => {
    const result = execute('docker', [...prefix, ...args], { stdio: 'inherit', timeout });
    if (result.error || result.status !== 0) {
      const error = new Error(result.error?.code === 'ETIMEDOUT' ? 'Deployment command timed out' : 'Deployment command failed');
      error.exitCode = result.error?.code === 'ETIMEDOUT' ? 124 : result.status > 0 ? result.status : 1;
      throw error;
    }
  };
  // Build/config failure must not interrupt a working release.
  invoke(['build'], 900000);
  try {
    invoke(['stop', 'caddy', 'web', 'api', 'worker'], 60000);
    // Never reuse an exited-success migrator from a previous attempt/image.
    invoke(['rm', '-f', 'migrator'], 30000);
    invoke(['up', '-d', '--wait', '--wait-timeout', String(waitTimeout)], waitTimeout * 1000);
  } catch (error) {
    try { invoke(['stop', 'caddy', 'web', 'api', 'worker', 'migrator'], 60000); }
    catch { console.error('Deployment cleanup failed; inspect and stop project containers before retrying'); }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [projectName, envFile, ...extra] = process.argv.slice(2);
  try {
    if (extra.length) throw new Error('Usage: node scripts/deploy.mjs <project-name> <env-file>');
    deploy({ projectName, envFile });
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
