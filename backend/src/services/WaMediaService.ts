/**
 * WhatsApp media upload — stores an image in a public S3 folder and returns its link.
 *
 * WhatsApp sends fetch header and carousel-card images from a public link (the .data row's
 * `img` / `c{i}_media`). Pasted links break when they point at a format Meta refuses (AVIF,
 * WebP) or a page that isn't an image, and that only shows up as "Media upload error" at send
 * time. Uploading through here checks the file first and gives a link Meta can always fetch.
 *
 * Off unless WA_MEDIA_UPLOAD=true and the bucket settings are present:
 *   WA_MEDIA_S3_BUCKET     bucket whose `wa-media/` folder is publicly readable
 *   WA_MEDIA_S3_REGION     its region (default eu-north-1)
 *   WA_MEDIA_PUBLIC_BASE   public base URL for the bucket (S3 website/endpoint or CloudFront)
 * The server's AWS credentials need s3:PutObject on <bucket>/wa-media/*. The journey archive
 * bucket is private and is never used for this.
 */
import { randomUUID } from 'crypto';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

export const WA_MEDIA_MAX_BYTES = 5 * 1024 * 1024; // WhatsApp's image header limit
export const WA_MEDIA_PREFIX = 'wa-media/';

export interface WaMediaConfig { enabled: boolean; bucket: string; region: string; publicBase: string; reason?: string }
export type WaMediaUploadResult =
  | { ok: true; url: string; key: string; contentType: string; bytes: number }
  | { ok: false; status: number; error: string };

const on = (v: unknown): boolean => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());

export function waMediaConfig(env: NodeJS.ProcessEnv = process.env): WaMediaConfig {
  const bucket = String(env.WA_MEDIA_S3_BUCKET || '').trim();
  const region = String(env.WA_MEDIA_S3_REGION || 'eu-north-1').trim();
  const publicBase = String(env.WA_MEDIA_PUBLIC_BASE || '').trim().replace(/\/+$/, '');
  if (!on(env.WA_MEDIA_UPLOAD)) return { enabled: false, bucket, region, publicBase, reason: 'WA_MEDIA_UPLOAD is off' };
  if (!bucket) return { enabled: false, bucket, region, publicBase, reason: 'WA_MEDIA_S3_BUCKET is not set' };
  if (!/^https:\/\/\S+$/i.test(publicBase)) return { enabled: false, bucket, region, publicBase, reason: 'WA_MEDIA_PUBLIC_BASE must be an https:// URL' };
  return { enabled: true, bucket, region, publicBase };
}

/** The image type from the file's first bytes — the name and the browser's type are not trusted. */
export function sniffImageType(buf: Buffer): { contentType: 'image/jpeg' | 'image/png'; ext: 'jpg' | 'png' } | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { contentType: 'image/jpeg', ext: 'jpg' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { contentType: 'image/png', ext: 'png' };
  return null;
}

/** A readable name for formats people commonly try, so the error says what was wrong. */
function describeFormat(buf: Buffer): string {
  const head = buf.subarray(0, 16).toString('latin1');
  if (head.slice(4, 12) === 'ftypavif' || head.slice(4, 12) === 'ftypavis') return 'AVIF';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'WebP';
  if (head.startsWith('GIF8')) return 'GIF';
  if (head.slice(4, 8) === 'ftyp') return 'HEIC/HEIF';
  if (/^\s*</.test(head)) return 'HTML/SVG';
  return 'an unknown format';
}

export function waMediaKey(ext: string, now: Date = new Date()): string {
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return `${WA_MEDIA_PREFIX}${ym}/${randomUUID()}.${ext}`;
}

export interface WaMediaDeps {
  env?: NodeJS.ProcessEnv;
  put?: (cfg: WaMediaConfig, key: string, body: Buffer, contentType: string) => Promise<void>;
  /** Confirms the public link serves the image (status + type). */
  check?: (url: string) => Promise<{ ok: boolean; status: number; contentType: string }>;
}

let _s3: { region: string; client: S3Client } | undefined;
async function s3Put(cfg: WaMediaConfig, key: string, body: Buffer, contentType: string): Promise<void> {
  if (!_s3 || _s3.region !== cfg.region) _s3 = { region: cfg.region, client: new S3Client({ region: cfg.region }) };
  await _s3.client.send(new PutObjectCommand({
    Bucket: cfg.bucket, Key: key, Body: body, ContentType: contentType,
    CacheControl: 'public, max-age=31536000, immutable', // the key is unique, so the file never changes
  }));
}

async function publicCheck(url: string): Promise<{ ok: boolean; status: number; contentType: string }> {
  const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
  return { ok: r.ok, status: r.status, contentType: r.headers.get('content-type') || '' };
}

export async function uploadWaImage(body: unknown, deps: WaMediaDeps = {}): Promise<WaMediaUploadResult> {
  const cfg = waMediaConfig(deps.env);
  if (!cfg.enabled) return { ok: false, status: 503, error: `Image upload is not available: ${cfg.reason}` };
  const buf = Buffer.isBuffer(body) ? body : null;
  if (!buf || !buf.length) return { ok: false, status: 400, error: 'No image received. Send the file as the request body.' };
  if (buf.length > WA_MEDIA_MAX_BYTES) return { ok: false, status: 413, error: `Image is ${(buf.length / 1048576).toFixed(1)} MB; WhatsApp allows up to 5 MB.` };
  const type = sniffImageType(buf);
  if (!type) return { ok: false, status: 415, error: `This file is ${describeFormat(buf)}. WhatsApp images must be JPEG or PNG.` };

  const key = waMediaKey(type.ext);
  const url = `${cfg.publicBase}/${key}`;
  try {
    await (deps.put || s3Put)(cfg, key, buf, type.contentType);
  } catch (err) {
    return { ok: false, status: 502, error: `Upload to S3 failed: ${(err as Error).message}` };
  }
  // A bucket that isn't public (or a wrong base URL) would upload fine and then fail every
  // send, so the link is fetched once before it is handed out.
  try {
    const c = await (deps.check || publicCheck)(url);
    if (!c.ok) return { ok: false, status: 502, error: `Uploaded, but the public link returns HTTP ${c.status}. Check the bucket's public-read policy and WA_MEDIA_PUBLIC_BASE.` };
    if (c.contentType && !c.contentType.toLowerCase().startsWith('image/')) {
      return { ok: false, status: 502, error: `Uploaded, but the public link serves "${c.contentType}", not an image.` };
    }
  } catch (err) {
    return { ok: false, status: 502, error: `Uploaded, but the public link could not be checked: ${(err as Error).message}` };
  }
  return { ok: true, url, key, contentType: type.contentType, bytes: buf.length };
}
