import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('R10 least-privilege production environment mappings', () => {
  it('maps required email credentials and application URL only into API runtime', () => {
    const compose = read('infra/docker-compose.yml');
    const api = compose.split('  api:')[1].split('  web:')[0];
    for (const key of ['RESEND_API_KEY', 'EMAIL_FROM', 'APP_URL']) {
      expect(api).toContain(`${key}: \${${key}:?${key} required}`);
      expect(compose.match(new RegExp(`^      ${key}:`, 'gm'))).toHaveLength(1);
    }
    expect(compose).toContain('REDIS_TLS: ${REDIS_TLS:-true}');
  });

  it('keeps credentials out of Web, build arguments and Dockerfiles', () => {
    const compose = read('infra/docker-compose.yml');
    const web = compose.split('  web:')[1].split('  worker:')[0];
    expect(web).not.toMatch(/DATABASE_URL|REDIS_URL|BETTER_AUTH_SECRET|RESEND_API_KEY|EMAIL_FROM|APP_URL/);
    expect(compose.match(/^      args:/gm)).toHaveLength(1);
    expect(web).toContain('        NEXT_PUBLIC_API_URL: ${NEXT_PUBLIC_API_URL:?NEXT_PUBLIC_API_URL required}');
    expect(web).not.toMatch(/^      NEXT_PUBLIC_API_URL:/m);
    for (const name of ['api', 'worker', 'web', 'migrate']) {
      expect(read(`infra/docker/${name}.Dockerfile`)).not.toMatch(/RESEND_API_KEY|EMAIL_FROM|APP_URL|BETTER_AUTH_SECRET/);
    }
    expect(read('.dockerignore')).toContain('**/.env');
    expect(read('.dockerignore')).toContain('**/.env.*');
  });

  it('passes only the public origin to the Web build stage before next build', () => {
    const file = read('infra/docker/web.Dockerfile');
    expect(file).toMatch(/ARG NEXT_PUBLIC_API_URL\r?\nENV NEXT_PUBLIC_API_URL=\$NEXT_PUBLIC_API_URL/);
    expect(file.indexOf('ARG NEXT_PUBLIC_API_URL')).toBeLessThan(file.indexOf('RUN pnpm --filter @floz/web build'));
    expect(file.split('FROM node:')[2]).not.toContain('NEXT_PUBLIC_API_URL');
    expect(file).not.toMatch(/next.config\.(ts|js)|transpileModule/);
  });
});
