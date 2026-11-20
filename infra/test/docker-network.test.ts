import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const compose = readFileSync(resolve(__dirname, '../docker-compose.yml'), 'utf8').replace(/\r\n/g, '\n');
const services = compose.split('\nnetworks:')[0];
const service = (name: string) => services.split(new RegExp(`^  ${name}:\\n`, 'm'))[1].split(/\n  [a-z]+:\n/)[0];

describe('R08 Docker network boundaries', () => {
  it('keeps dynamic allocations outside the fixed trusted proxy address', () => {
    expect(compose).toMatch(/subnet: 172\.30\.0\.0\/24\n          ip_range: 172\.30\.0\.128\/25/);
    expect(service('caddy')).toContain('TRUSTED_PROXY_IPS: 172.30.0.2');
  });

  it('gives only dependency consumers a separate outbound bridge', () => {
    for (const name of ['api', 'worker', 'migrator']) {
      expect(service(name)).toContain('networks: [private, egress]');
      expect(service(name)).not.toContain('ingress:');
    }
    expect(service('web')).toContain('networks: [private]');
    expect(service('caddy')).not.toContain('egress');
    expect(compose).toMatch(/\n  egress:\n    driver: bridge\n    internal: false\n/);
    expect(compose).toMatch(/\n  private:\n    internal: true\n/);
  });

  it('keeps Caddy the sole published ingress and preserves proxy identity', () => {
    expect(service('caddy')).toContain('ports: ["80:80", "443:443"]');
    expect(service('caddy')).toContain('ipv4_address: 172.30.0.2');
    expect(service('api')).toContain('TRUSTED_PROXY_IPS: 172.30.0.2');
    expect(compose.match(/^    ports:/gm)).toHaveLength(1);
    for (const name of ['api', 'web', 'worker', 'migrator']) expect(service(name)).not.toMatch(/\bports:/);
    for (const name of ['worker', 'migrator']) expect(service(name)).not.toMatch(/\bexpose:/);
    expect(compose).not.toMatch(/network_mode:|privileged:|cap_add:|dns:|extra_hosts:/);
    expect(compose).toContain('subnet: 172.30.0.0/24');
  });
});
