// WaMediaService (S3 upload for WhatsApp images), the /media routes, and the node header
// image (headerMedia) in .data rows. S3 and the public-link check are injected/stubbed.
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';

const { mockQuery, s3Send } = vi.hoisted(() => ({ mockQuery: vi.fn(), s3Send: vi.fn() }));
vi.mock('../src/config/database.js', () => ({ default: { query: mockQuery }, query: mockQuery }));
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class { send = s3Send; },
  PutObjectCommand: class { constructor(public input: Record<string, unknown>) {} },
}));

import { uploadWaImage, waMediaConfig, sniffImageType, waMediaKey, WA_MEDIA_MAX_BYTES } from '../src/services/WaMediaService.js';
import { ChatHeadV1Service } from '../src/services/ChatHeadV1Service.js';
import chatheadRouter from '../src/routes/chatheadV1.js';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(50, 2)]);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif'), Buffer.alloc(20)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(20)]);
const ENV = { WA_MEDIA_UPLOAD: 'true', WA_MEDIA_S3_BUCKET: 'rayna-wa-media', WA_MEDIA_PUBLIC_BASE: 'https://cdn.example.com/' };
// expect.stringContaining returns `any`; typed as unknown for the no-unsafe-assignment rule.
const has = (text: string): unknown => expect.stringContaining(text) as unknown;
const okCheck = vi.fn(async () => ({ ok: true, status: 200, contentType: 'image/jpeg' }));

describe('waMediaConfig', () => {
  it('is off by default and says why', () => {
    expect(waMediaConfig({})).toMatchObject({ enabled: false, reason: 'WA_MEDIA_UPLOAD is off' });
    expect(waMediaConfig({ WA_MEDIA_UPLOAD: 'true' })).toMatchObject({ enabled: false, reason: 'WA_MEDIA_S3_BUCKET is not set' });
    expect(waMediaConfig({ WA_MEDIA_UPLOAD: 'true', WA_MEDIA_S3_BUCKET: 'b', WA_MEDIA_PUBLIC_BASE: 'http://x' }).enabled).toBe(false);
  });
  it('is on with flag + bucket + https base; trailing slash dropped, region defaults', () => {
    expect(waMediaConfig(ENV)).toEqual({ enabled: true, bucket: 'rayna-wa-media', region: 'eu-north-1', publicBase: 'https://cdn.example.com' });
  });
});

describe('sniffImageType / waMediaKey', () => {
  it('reads JPEG and PNG from bytes, rejects the rest', () => {
    expect(sniffImageType(JPEG)).toEqual({ contentType: 'image/jpeg', ext: 'jpg' });
    expect(sniffImageType(PNG)).toEqual({ contentType: 'image/png', ext: 'png' });
    expect(sniffImageType(AVIF)).toBeNull();
    expect(sniffImageType(Buffer.from('<svg/>'))).toBeNull();
  });
  it('keys live under wa-media/<yyyy-mm>/<uuid>.<ext>', () => {
    expect(waMediaKey('png', new Date('2026-12-04T10:00:00Z'))).toMatch(/^wa-media\/2026-12\/[0-9a-f-]{36}\.png$/);
  });
});

describe('uploadWaImage', () => {
  beforeEach(() => okCheck.mockClear());

  it('uploads a JPEG and returns its public link after checking it', async () => {
    const put = vi.fn(async () => {});
    const r = await uploadWaImage(JPEG, { env: ENV, put, check: okCheck });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.url).toMatch(/^https:\/\/cdn\.example\.com\/wa-media\/\d{4}-\d{2}\/[0-9a-f-]{36}\.jpg$/);
    expect(put).toHaveBeenCalledWith(expect.objectContaining({ bucket: 'rayna-wa-media' }), r.key, JPEG, 'image/jpeg');
    expect(okCheck).toHaveBeenCalledWith(r.url);
  });

  it('uses the real S3 client with content type and long cache', async () => {
    s3Send.mockResolvedValueOnce({});
    const r = await uploadWaImage(PNG, { env: ENV, check: okCheck });
    expect(r.ok).toBe(true);
    const cmd = s3Send.mock.calls[0][0] as { input: Record<string, unknown> };
    expect(cmd.input).toMatchObject({ Bucket: 'rayna-wa-media', ContentType: 'image/png', CacheControl: has('immutable') });
    expect(String(cmd.input.Key)).toMatch(/^wa-media\/.+\.png$/);
  });

  it('refuses when switched off — nothing is uploaded', async () => {
    const put = vi.fn();
    expect(await uploadWaImage(JPEG, { env: {}, put })).toMatchObject({ ok: false, status: 503 });
    expect(put).not.toHaveBeenCalled();
  });

  it('names the wrong format (AVIF, WebP) and rejects empty / oversized files', async () => {
    const put = vi.fn();
    expect(await uploadWaImage(AVIF, { env: ENV, put })).toMatchObject({ ok: false, status: 415, error: has('AVIF') });
    expect(await uploadWaImage(WEBP, { env: ENV, put })).toMatchObject({ ok: false, status: 415, error: has('WebP') });
    expect(await uploadWaImage(Buffer.alloc(0), { env: ENV, put })).toMatchObject({ ok: false, status: 400 });
    expect(await uploadWaImage({}, { env: ENV, put })).toMatchObject({ ok: false, status: 400 });
    const big = Buffer.concat([JPEG, Buffer.alloc(WA_MEDIA_MAX_BYTES)]);
    expect(await uploadWaImage(big, { env: ENV, put })).toMatchObject({ ok: false, status: 413 });
    expect(put).not.toHaveBeenCalled();
  });

  it('reports an S3 failure and a link that is not public', async () => {
    expect(await uploadWaImage(JPEG, { env: ENV, put: async () => { throw new Error('AccessDenied'); }, check: okCheck }))
      .toMatchObject({ ok: false, status: 502, error: has('AccessDenied') });
    expect(await uploadWaImage(JPEG, { env: ENV, put: async () => {}, check: async () => ({ ok: false, status: 403, contentType: '' }) }))
      .toMatchObject({ ok: false, status: 502, error: has('HTTP 403') });
    expect(await uploadWaImage(JPEG, { env: ENV, put: async () => {}, check: async () => ({ ok: true, status: 200, contentType: 'text/html' }) }))
      .toMatchObject({ ok: false, status: 502, error: has('text/html') });
  });
});

describe('node header image in .data rows (headerMedia)', () => {
  type Row = Record<string, string>;
  const savedRows = (): Row[] => JSON.parse(String((mockQuery.mock.calls.at(-1)?.[1] as unknown[] | undefined)?.[2] ?? '[]')) as Row[];
  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue({ rows: [{ id: 9, filename: 'f.data' }] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('sets img on every row, over the row value and the template image', async () => {
    await ChatHeadV1Service.buildAndSaveDataFile(
      [{ phone: '971505671946', vars: { img: 'https://own/x.png' } }, { phone: '971505671947' }],
      { defaultMedia: 'https://tpl/h.jpg', headerMedia: ' https://cdn/node.jpg ' },
    );
    expect(savedRows().map(r => r.img)).toEqual(['https://cdn/node.jpg', 'https://cdn/node.jpg']);
  });

  it('ignores a value that is not a link (falls back to today\'s behaviour)', async () => {
    await ChatHeadV1Service.buildAndSaveDataFile([{ phone: '971505671946' }], { defaultMedia: 'https://tpl/h.jpg', headerMedia: 'not-a-link' });
    expect(savedRows()[0].img).toBe('https://tpl/h.jpg');
  });

  it('is not used for a carousel', async () => {
    await ChatHeadV1Service.buildAndSaveDataFile([{ phone: '971505671946' }],
      { headerMedia: 'https://cdn/node.jpg', carousel: { cards: [{ media: 'https://c/0.jpg', urls: [] }, { media: 'https://c/1.jpg', urls: [] }], vars: [] } });
    const row = savedRows()[0];
    expect(row.img).toBeUndefined();
    expect(row).toMatchObject({ c0_media: 'https://c/0.jpg', c1_media: 'https://c/1.jpg' });
  });

  it('sendBroadcast with headerMedia skips the template image lookup', async () => {
    const lookup = vi.spyOn(ChatHeadV1Service, 'fetchTemplateMedia');
    const build = vi.spyOn(ChatHeadV1Service, 'buildAndSaveDataFile');
    vi.spyOn(ChatHeadV1Service, 'uploadDataFile').mockResolvedValue({ ok: false, response: 'stop here', parsed: null, chatheadFilename: null } as never);
    await ChatHeadV1Service.sendBroadcast({ contacts: [{ phone: '971505671946' }], channelId: 191, templateId: 1, headerMedia: 'https://cdn/node.jpg' } as never);
    expect(lookup).not.toHaveBeenCalled();
    expect(build.mock.calls[0][1]).toMatchObject({ headerMedia: 'https://cdn/node.jpg', defaultMedia: null });
  });
});

describe('routes /media/status and /media/upload', () => {
  let server: Server; let base = '';
  const saved = { ...process.env };
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/', chatheadRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.close(); process.env = saved; });
  beforeEach(() => { for (const k of Object.keys(ENV)) delete process.env[k]; s3Send.mockReset(); });

  it('status: off by default, on with the env', async () => {
    let j = await (await fetch(`${base}/media/status`)).json() as { data: { enabled: boolean; reason?: string } };
    expect(j.data).toMatchObject({ enabled: false, reason: 'WA_MEDIA_UPLOAD is off' });
    Object.assign(process.env, ENV);
    j = await (await fetch(`${base}/media/status`)).json() as { data: { enabled: boolean } };
    expect(j.data).toMatchObject({ enabled: true, maxBytes: WA_MEDIA_MAX_BYTES });
  });

  it('upload: 503 when off; 415 for AVIF; 200 with url for a JPEG', async () => {
    let r = await fetch(`${base}/media/upload`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: JPEG });
    expect(r.status).toBe(503);
    Object.assign(process.env, ENV);
    r = await fetch(`${base}/media/upload`, { method: 'POST', headers: { 'Content-Type': 'image/avif' }, body: AVIF });
    expect(r.status).toBe(415);
    s3Send.mockResolvedValueOnce({});
    // The public-link check goes through global fetch; answer it here, pass everything else on.
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://cdn.example.com/')) return new Response(null, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      return realFetch(input, init);
    });
    r = await fetch(`${base}/media/upload`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: JPEG });
    spy.mockRestore();
    const j = await r.json() as { success: boolean; data: { url: string } };
    expect(r.status).toBe(200);
    expect(j.data.url).toMatch(/^https:\/\/cdn\.example\.com\/wa-media\/.+\.jpg$/);
  });
});
