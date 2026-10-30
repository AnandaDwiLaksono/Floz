import 'reflect-metadata';
import { createRequire } from 'node:module';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { Controller, Post, UploadedFile, UseInterceptors, type INestApplication } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureApp } from '../src/configure-app.js';

const localRequire = createRequire(__filename);
const platformRequire = createRequire(localRequire.resolve('@nestjs/platform-express'));
const multer = platformRequire('multer');
const expressRequire = createRequire(localRequire.resolve('express'));
const qs = expressRequire('qs');
const cliRequire = createRequire(localRequire.resolve('@nestjs/cli/package.json'));
const angularRequire = createRequire(cliRequire.resolve('@angular-devkit/core'));
const ajvRequire = createRequire(angularRequire.resolve('ajv'));
const uri = ajvRequire('fast-uri');

@Controller('upload-probe')
class UploadProbeController {
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 8, fieldSize: 8 } }))
  upload(@UploadedFile() file: { buffer: Buffer }) {
    return { text: file.buffer.toString() };
  }
}

describe('R07 residual dependency security', () => {
  let app: INestApplication;
  let port: number;
  const filterCallbacks: Array<() => void> = [];
  let filterReady: () => void;
  let filterPending: Promise<void>;
  let aborted: Promise<void>;

  beforeAll(async () => {
    filterPending = new Promise(resolve => { filterReady = resolve; });
    const moduleRef = await Test.createTestingModule({ controllers: [UploadProbeController] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    configureApp(app);
    const expressApp = app.getHttpAdapter().getInstance();
    expressApp.post('/form-probe', (req: { body: unknown }, res: { json: (body: unknown) => void }) => res.json(req.body));
    const upload = multer({
      fileFilter: (_req: unknown, _file: unknown, cb: (error: Error | null, accept?: boolean) => void) => {
        filterCallbacks.push(() => cb(null, true));
        filterReady();
      }
    }).single('file');
    aborted = new Promise(resolve => {
      expressApp.post('/abort-probe', (req: { once: (event: string, cb: () => void) => void }, res: unknown, next: unknown) => {
        req.once('aborted', resolve);
        upload(req, res, next);
      });
    });
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => { if (app) await app.close(); });

  it('uses patched dependencies through actual parent resolution', () => {
    expect(platformRequire('multer/package.json').version).toBe('2.5.0');
    expect(expressRequire('qs/package.json').version).toBe('6.17.1');
    expect(ajvRequire('fast-uri/package.json').version).toBe('3.1.9');
  });

  it('preserves Nest upload handling and rejects oversized or unexpected files', async () => {
    const server = app.getHttpServer();
    expect((await request(server).post('/api/v1/upload-probe').attach('file', Buffer.from('safe'), 'safe.txt')).body).toEqual({ text: 'safe' });
    expect((await request(server).post('/api/v1/upload-probe').attach('file', Buffer.alloc(9), 'large.txt')).status).toBe(413);
    expect((await request(server).post('/api/v1/upload-probe').attach('other', Buffer.from('safe'), 'safe.txt')).status).toBe(400);
  });

  it('survives request abort while an asynchronous fileFilter is pending', async () => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/abort-probe', method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=probe' } });
    req.on('error', () => {});
    req.setTimeout(2000, () => req.destroy(new Error('Probe timed out')));
    req.write('--probe\r\nContent-Disposition: form-data; name="file"; filename="safe.txt"\r\nContent-Type: text/plain\r\n\r\nsafe');
    await filterPending;
    req.destroy();
    await aborted;
    await delay(20);
    filterCallbacks.splice(0).forEach(callback => callback());
    await delay(50);
    expect((await request(app.getHttpServer()).post('/api/v1/upload-probe').attach('file', Buffer.from('alive'), 'safe.txt')).status).toBe(201);
  });

  it('preserves nested form parsing and safely serializes shadowed toString in comma arrays', async () => {
    const response = await request(app.getHttpServer()).post('/form-probe').type('form').send('a[b]=value&a[c]=two&__proto__[polluted]=yes');
    expect(response.body).toEqual({ a: { b: 'value', c: 'two' } });
    expect(Object.prototype).not.toHaveProperty('polluted');
    for (const encodeValuesOnly of [false, true]) {
      expect(() => qs.stringify({ a: [{ toString: 'x' }] }, { arrayFormat: 'comma', encodeValuesOnly })).not.toThrow();
    }
    expect(qs.parse(qs.stringify({ a: ['one', 'two'] }))).toEqual({ a: ['one', 'two'] });
  });

  it('rejects ambiguous URI authorities without decoding encoded schemes', () => {
    for (const input of ['http://a@b@evil.example/', 'http://exa\tmple.example/']) expect(uri.parse(input).error).toBeTruthy();
    expect(uri.normalize('%6Aavascript:alert(1)')).not.toBe('javascript:alert(1)');
    expect(uri.serialize({ path: 'javascript:alert(1)' }, { reference: 'suffix' })).toBe('javascript%3Aalert(1)');
    expect(uri.normalize('../x')).toBe('../x');
    expect(uri.resolve('https://safe.example/a/b/', uri.normalize('../x'))).toBe(uri.resolve('https://safe.example/a/b/', '../x'));
    expect(uri.normalize('HTTPS://EXAMPLE.COM/a')).toBe('https://example.com/a');
  });
});
