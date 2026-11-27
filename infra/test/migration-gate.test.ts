import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deploy } from '../../scripts/deploy.mjs';

const root = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n');
const result = (status: number | null, code?: string) => ({ status, error: code ? { code } : undefined });

describe('R11 migration startup ordering', () => {
  it('rejects overlapping releases before any Docker command and unlocks on exit', () => {
    const directory = mkdtempSync(resolve(tmpdir(), 'floz-release-'));
    const options = { projectName: 'floz-test', envFile: 'synthetic.env', lockPath: resolve(directory, 'release.lock') };
    const nested = () => deploy({ ...options, projectName: 'other-checkout' }, () => { throw new Error('unexpected Docker invocation'); });
    try {
      expect(() => deploy(options, () => {
        expect(nested).toThrow(/release lock/);
        return result(17);
      })).toThrowError(expect.objectContaining({ exitCode: 17 }));
      expect(nested).toThrow('unexpected Docker invocation');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('requires successful migration before API and Worker startup', () => {
    const compose = read('infra/docker-compose.yml');
    for (const name of ['api', 'worker']) {
      const service = compose.split(new RegExp(`^  ${name}:\\n`, 'm'))[1].split(/\n  [a-z]+:\n/)[0];
      expect(service).toContain('    depends_on:\n      migrator:\n        condition: service_completed_successfully');
    }
  });


  it('rejects missing identity and invalid deadlines before any Docker command', () => {
    for (const options of [{ projectName: '', envFile: 'qa.env' }, { projectName: 'qa', envFile: '' }, { projectName: 'qa', envFile: 'qa.env', waitTimeout: 0 }]) {
      expect(() => deploy(options, () => { throw new Error('Docker must not run'); })).toThrow(/required/);
    }
  });
});
