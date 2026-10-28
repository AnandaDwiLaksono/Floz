import 'reflect-metadata';
import { request as httpRequest } from 'node:http';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Request, Response } from 'express';
import { configureApp } from '../src/configure-app.js';

describe('body-parser compressed request security (GHSA-27r3-jxmh-p828)', () => {
  let app: INestApplication;
  let port: number;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({}).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    configureApp(app);
    app.use('/parser-probe', (req: Request, res: Response) => res.json(req.body));
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => { if (app) await app.close(); });

  function send(body: Buffer, contentType = 'application/json', encoding?: string, path = '/parser-probe') {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1', port, path, method: 'POST', agent: false,
        headers: {
          'Content-Type': contentType,
          'Content-Length': body.length,
          ...(encoding ? { 'Content-Encoding': encoding } : {})
        }
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode!, body: data }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('Request timed out')));
      req.end(body);
    });
  }

  const encodings = [
    ['identity', (body: Buffer) => body],
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync]
  ] as const;

  it.each(encodings)('preserves JSON and nested urlencoded parsing with %s', async (encoding, compress) => {
    const json = await send(compress(Buffer.from('{"a":1}')), 'application/json', encoding);
    expect(json).toEqual({ status: 200, body: '{"a":1}' });
    const form = await send(compress(Buffer.from('a[b]=value&a[c]=two')), 'application/x-www-form-urlencoded', encoding);
    expect(form.status).toBe(200);
    expect(JSON.parse(form.body)).toEqual({ a: { b: 'value', c: 'two' } });
  });

  it.each(['application/json', 'application/x-www-form-urlencoded'])('survives gzip trailing bytes for %s', async contentType => {
    // Upstream regression vector: a complete frame, zero byte, then 100 KiB trailing data.
    const raw = contentType === 'application/json' ? '{"a":1}' : 'a=1';
    const body = Buffer.concat([gzipSync(raw), Buffer.from([0]), Buffer.alloc(100 * 1024, 0x58)]);
    const response = await send(body, contentType, 'gzip');
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ a: contentType === 'application/json' ? 1 : '1' });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect((await send(Buffer.from('{"alive":true}'))).status).toBe(200);
  });

  it('rejects malformed JSON, compressed data and oversized inflated bodies without losing availability', async () => {
    expect((await send(Buffer.from('{'))).status).toBe(400);
    expect((await send(Buffer.from('not gzip'), 'application/json', 'gzip')).status).toBe(400);
    expect((await send(gzipSync('{'), 'application/json', 'gzip')).status).toBe(400);
    expect((await send(gzipSync(JSON.stringify({ text: 'x'.repeat(1048576) })), 'application/json', 'gzip')).status).toBe(413);
    expect((await send(gzipSync('{}'), 'application/json; charset=utf-999', 'gzip')).status).toBe(415);
    expect((await send(Buffer.from('{}'), 'application/json', 'unknown')).status).toBe(415);
    expect((await send(Buffer.from('{}'))).status).toBe(200);
  });
});
