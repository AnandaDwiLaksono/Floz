import { spawnSync } from 'node:child_process';
import { mkdirSync, rmdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const composeFile = fileURLToPath(new URL('../infra/docker-compose.yml', import.meta.url));
const caddyFile = fileURLToPath(new URL('../infra/Caddyfile', import.meta.url));
const services = ['caddy', 'api', 'worker', 'migrator'];
const digest = /^ghcr\.io\/[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)+@sha256:[a-f0-9]{64}$/;
const caddyDigest = 'caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d';

// Dependency ordering alone does not stop an already-running previous release.
/**
 * @param {{ projectName: string, envFile: string, waitTimeout?: number, lockPath?: string }} options
 * @param {(command: string, args: string[], options: import('node:child_process').SpawnSyncOptions) => { status: number | null, stdout?: Buffer | string | null, error?: { code?: string } }} execute
 */
export function deploy({ projectName, envFile, waitTimeout = 120, lockPath = '/run/lock/floz-release' }, execute = spawnSync) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectName ?? '') || !envFile ||
      !Number.isInteger(waitTimeout) || waitTimeout < 60 || waitTimeout > 900) {
    throw new Error('Explicit project name, env file and wait timeout (60..900 seconds) required');
  }
  const prefix = ['compose', '--project-name', projectName, '--env-file', resolve(envFile), '-f', composeFile];
  const command = (program, args, timeout, capture = false) => {
    const result = execute(program, args, { stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', timeout });
    if (result.error || result.status !== 0) {
      const step = program === 'curl' ? 'ingress probe' : args[0] === 'compose' ? args[prefix.length] : args[0];
      const error = new Error(`Deployment ${step} ${result.error?.code === 'ETIMEDOUT' ? 'timed out' : 'failed'}`);
      error.exitCode = result.error?.code === 'ETIMEDOUT' ? 124 : result.status > 0 ? result.status : 1;
      error.composeInterrupted = program === 'docker' && args[0] === 'compose' && result.status === null;
      throw error;
    }
    return String(result.stdout ?? '').trim();
  };
  const docker = (args, timeout, capture) => command('docker', args, timeout, capture);
  const invoke = (args, timeout, capture = false) => docker([...prefix, ...args], timeout, capture);
  try { mkdirSync(lockPath, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('FLOZ release lock held; inspect active or interrupted release');
    throw new Error('Cannot acquire FLOZ release lock');
  }
  // ponytail: one release host and lock; use a distributed lock before adding hosts.
  let unlock = true;
  try {
    const rendered = invoke(['config', '--format', 'json'], 30000, true);
    let config;
    try { config = JSON.parse(rendered); }
    catch { throw new Error('Invalid rendered Compose configuration'); }
    if (Object.keys(config.services ?? {}).length !== services.length || services.some((name) => {
      const service = config.services[name];
      return !service || service.build || service.platform !== 'linux/arm64' ||
        (name === 'caddy' ? service.image !== caddyDigest : !digest.test(service.image));
    })) throw new Error('Expected four backend services on linux/arm64 with immutable image digests');
    const host = config.services.caddy.environment?.API_HOST;
    if (typeof host !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(host)) throw new Error('Expected a single API DNS hostname');
    command('curl', ['--disable', '--retry-all-errors', '--version'], 5000, true);
    invoke(['pull'], 900000);
    for (const name of services) {
      if (docker(['image', 'inspect', '--platform', 'linux/arm64', '--format', '{{.Os}}/{{.Architecture}}', config.services[name].image], 30000, true) !== 'linux/arm64') {
        throw new Error(`Unexpected image platform for ${name}`);
      }
    }
    const present = invoke(['ps', '--all', '--orphans', '--services'], 30000, true);
    if (present && present.split(/\s+/).some((name) => !services.includes(name))) throw new Error('Unexpected project containers; use a dedicated backend project');
    docker(['run', '--rm', '--pull', 'never', '--network', 'none', '--platform', 'linux/arm64',
      ...Object.entries(config.services.caddy.environment).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
      '--mount', `type=bind,src=${caddyFile},dst=/etc/caddy/Caddyfile,readonly`, caddyDigest,
      'caddy', 'validate', '--config', '/etc/caddy/Caddyfile'], 30000, true);
    try {
      invoke(['stop', 'caddy'], 60000);
      invoke(['stop', 'api', 'worker', 'migrator'], 90000);
      // Never reuse an exited-success migrator from a previous attempt/image.
      invoke(['rm', '-f', 'migrator'], 30000);
      invoke(['up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', String(waitTimeout), 'api', 'worker'], (waitTimeout + 30) * 1000);
      invoke(['exec', '-T', 'worker', 'node', 'dist/readiness.js'], 15000);
      invoke(['up', '-d', '--no-build', '--pull', 'never', '--no-deps', '--wait', '--wait-timeout', String(waitTimeout), 'caddy'], (waitTimeout + 30) * 1000);
      const ready = command('curl', ['--disable', '--silent', '--fail', '--noproxy', '*', '--resolve', `${host}:443:127.0.0.1`,
        '--connect-timeout', '3', '--max-time', '5', '--retry', '30', '--retry-all-errors', '--retry-delay', '1', '--retry-max-time', String(waitTimeout),
        '--output', '/dev/null', '--write-out', '%{http_code}', `https://${host}/api/v1/health/ready`], (waitTimeout + 6) * 1000, true);
      if (ready !== '200') throw new Error('Ingress readiness did not return HTTP 200');
    } catch (error) {
      if (error.composeInterrupted) {
        unlock = false;
        console.error('Compose interrupted; release lock retained until Docker project is quiescent');
      }
      try { invoke(['stop', 'caddy', 'api', 'worker', 'migrator'], 90000); }
      catch {
        unlock = false;
        console.error('Deployment cleanup failed; release lock retained. Inspect and stop project containers before unlocking');
      }
      throw error;
    }
  } finally {
    if (unlock) rmdirSync(lockPath);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [projectName, envFile, ...extra] = process.argv.slice(2);
  try {
    if (extra.length) throw new Error('Usage: node scripts/deploy.mjs <project-name> <env-file>');
    if (process.platform !== 'linux' || process.arch !== 'arm64') throw new Error('Run release on the authorized Oracle ARM64 host');
    deploy({ projectName, envFile });
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
