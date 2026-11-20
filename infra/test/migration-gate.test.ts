import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deploy } from '../../scripts/deploy.mjs';

const root = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n');
const result = (status: number | null, code?: string) => ({ status, error: code ? { code } : undefined });

describe('R11 migration startup ordering', () => {
  it('requires successful migration before API and Worker startup', () => {
    const compose = read('infra/docker-compose.yml');
    for (const name of ['api', 'worker']) {
      const service = compose.split(`  ${name}:\n`)[1].split(/\n  [a-z]+:\n/)[0];
      expect(service).toContain('    depends_on:\n      migrator:\n        condition: service_completed_successfully');
    }
  });

  it('builds before downtime, stops writers and removes stale success before waiting', () => {
    const commands: string[][] = [];
    deploy({ projectName: 'floz-test', envFile: 'synthetic.env' }, (_file, args) => {
      commands.push(args.slice(args.indexOf('-f') + 2));
      return result(0);
    });
    expect(commands).toEqual([
      ['build'], ['stop', 'caddy', 'web', 'api', 'worker'], ['rm', '-f', 'migrator'],
      ['up', '-d', '--wait', '--wait-timeout', '120']
    ]);
  });

  for (const failure of [0, 1, 2, 3]) it(`propagates failure at deployment step ${failure}`, () => {
    const commands: string[][] = [];
    const run = () => deploy({ projectName: 'floz-test', envFile: 'synthetic.env' }, (_file, args) => {
      commands.push(args.slice(args.indexOf('-f') + 2));
      return result(commands.length - 1 === failure ? 17 : 0);
    });
    expect(run).toThrowError(expect.objectContaining({ exitCode: 17 }));
    if (failure === 0) expect(commands).toEqual([['build']]);
    else expect(commands.at(-1)).toEqual(['stop', 'caddy', 'web', 'api', 'worker', 'migrator']);
    if (failure < 3) expect(commands.some((args) => args[0] === 'up')).toBe(false);
  });

  it('distinguishes a deadline and does not mask it when cleanup also fails', () => {
    let calls = 0;
    expect(() => deploy({ projectName: 'floz-test', envFile: 'synthetic.env' }, () => {
      calls++;
      return calls < 4 ? result(0) : result(null, 'ETIMEDOUT');
    })).toThrowError(expect.objectContaining({ exitCode: 124 }));
    expect(calls).toBe(5);
  });

  it('rejects missing identity and invalid deadlines before any Docker command', () => {
    for (const options of [{ projectName: '', envFile: 'qa.env' }, { projectName: 'qa', envFile: '' }, { projectName: 'qa', envFile: 'qa.env', waitTimeout: 0 }]) {
      expect(() => deploy(options, () => { throw new Error('Docker must not run'); })).toThrow(/required/);
    }
  });
});
