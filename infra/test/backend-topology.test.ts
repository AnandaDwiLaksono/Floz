import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deploy } from '../../scripts/deploy.mjs';

const ref = (name: string) => `ghcr.io/floz/${name}@sha256:${'a'.repeat(64)}`;
const services = Object.fromEntries(['caddy', 'api', 'worker', 'migrator'].map((name) => [name, { image: ref(name), platform: 'linux/arm64' }]));
services.caddy = { image: 'caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d', platform: 'linux/arm64' };

function run(failAt?: string, overrides = {}) {
  const calls: string[] = [];
  const release = () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'floz-release-'));
    try { deploy({ projectName: 'floz-test', envFile: 'synthetic.env', lockPath: resolve(dir, 'lock') }, (command, args) => {
      const step = command === 'curl' ? `curl ${args.at(-1)}` : args[0] === 'compose' ? args.slice(args.indexOf('-f') + 2).join(' ') : args.slice(0, 2).join(' ');
      calls.push(step);
      const rendered = { ...services, caddy: { ...services.caddy, environment: { API_HOST: 'api.example.test' } }, ...overrides };
      return { status: step === failAt ? 19 : 0, stdout: step.startsWith('config') ? JSON.stringify({ services: rendered }) : step === 'image inspect' ? 'linux/arm64\n' : step.startsWith('curl https:') ? '200' : '' };
    }); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  return { calls, release };
}

describe('Oracle release', () => {
  it('rejects mutable runtime images before pulling or stopping', () => {
    const { calls, release } = run(undefined, { worker: { image: 'ghcr.io/floz/worker:latest', platform: 'linux/arm64' } });
    expect(release).toThrow(/digest/);
    expect(calls).toEqual(['config --format json']);
  });

  it('pulls and verifies artifacts before downtime, then gates ingress on backend startup', () => {
    const { calls, release } = run();
    release();
    expect(calls).toEqual([
      'config --format json', 'curl --version', 'pull', ...Array(4).fill('image inspect'), 'ps --all --orphans --services', 'run --rm',
      'stop caddy', 'stop api worker migrator', 'rm -f migrator',
      'up -d --no-build --pull never --wait --wait-timeout 120 api worker',
      'exec -T worker node dist/readiness.js', 'up -d --no-build --pull never --no-deps --wait --wait-timeout 120 caddy',
      'curl https://api.example.test/api/v1/health/ready',
    ]);
  });

  it('leaves a running release alone on failed pull; stops writers and migrator on failed startup', () => {
    const pull = run('pull');
    expect(pull.release).toThrowError(expect.objectContaining({ exitCode: 19 }));
    expect(pull.calls).toEqual(['config --format json', 'curl --version', 'pull']);
    const startup = run('up -d --no-build --pull never --wait --wait-timeout 120 api worker');
    expect(startup.release).toThrowError(expect.objectContaining({ exitCode: 19 }));
    expect(startup.calls.at(-1)).toBe('stop caddy api worker migrator');
    expect(startup.calls.some((call) => call.startsWith('exec'))).toBe(false);
  });

  it('stops the release when the ingress TLS probe fails', () => {
    const { calls, release } = run('curl https://api.example.test/api/v1/health/ready');
    expect(release).toThrowError(expect.objectContaining({ exitCode: 19 }));
    expect(calls.at(-1)).toBe('stop caddy api worker migrator');
  });

  it('keeps the release lock after a Compose timeout even when cleanup reports success', () => {
    const directory = mkdtempSync(resolve(tmpdir(), 'floz-release-'));
    const options = { projectName: 'floz-test', envFile: 'synthetic.env', lockPath: resolve(directory, 'lock') };
    try {
      expect(() => deploy(options, (_command, args) => {
        if (args[0] === 'compose' && args.includes('config')) return { status: 0, stdout: JSON.stringify({ services: { ...services, caddy: { ...services.caddy, environment: { API_HOST: 'api.example.test' } } } }) };
        if (args[0] === 'image') return { status: 0, stdout: 'linux/arm64' };
        if (args.includes('up')) return { status: null, error: { code: 'ETIMEDOUT' } };
        return { status: 0 };
      })).toThrowError(expect.objectContaining({ exitCode: 124 }));
      expect(() => deploy(options, () => { throw new Error('unexpected Docker invocation'); })).toThrow(/release lock/);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('does not compose Web or forward outside the API v1 boundary', () => {
    const compose = readFileSync(resolve(__dirname, '../docker-compose.yml'), 'utf8');
    const caddy = readFileSync(resolve(__dirname, '../Caddyfile'), 'utf8');
    expect(compose).not.toMatch(/^  web:|NEXT_PUBLIC_API_URL|^    build:/m);
    expect(caddy).toContain('path /api/v1/*');
    expect(caddy).not.toMatch(/reverse_proxy web|path \/api\/\*/);
    expect(caddy).toContain('respond 404');
  });
});
