'use client';

/**
 * WhatsApp image upload for the journey WhatsApp node.
 *
 *   <WaImageUpload>   an "Upload image" button: picks a JPEG/PNG, uploads it to the public
 *                     WhatsApp media folder (S3) and hands back the link. Hidden unless the
 *                     backend has upload switched on (GET /media/status).
 *   <WaHeaderImage>   the header image field for a normal (non-carousel) template sent as a
 *                     broadcast: link input + upload + preview. Saved as the node's waImage,
 *                     which the sender puts in every recipient's `img`. Empty → each row's /
 *                     the template's own image, exactly as before.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { getWhatsAppMediaStatus, uploadWhatsAppImage } from '@/lib/api';

export const WA_IMAGE_TYPES = ['image/jpeg', 'image/png'];
export const WA_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Problem with a picked file before it is sent, or null. The server checks again from the bytes. */
export function waImageFileProblem(file: { type: string; size: number; name?: string }): string | null {
  if (!WA_IMAGE_TYPES.includes(file.type)) return `${file.name || 'This file'} is not JPEG or PNG — WhatsApp images must be JPEG or PNG.`;
  if (file.size > WA_IMAGE_MAX_BYTES) return `Image is ${(file.size / 1048576).toFixed(1)} MB; WhatsApp allows up to 5 MB.`;
  return null;
}

const isHttpUrl = (v: unknown): boolean => /^https?:\/\/\S+$/i.test(String(v ?? '').trim());

// One status request per page load, shared by every button.
let statusPromise: Promise<boolean> | null = null;
export function waUploadEnabled(): Promise<boolean> {
  // Any failure (network, older backend without the route) just hides the buttons.
  statusPromise ||= Promise.resolve().then(() => getWhatsAppMediaStatus()).then(r => !!r?.data?.enabled).catch(() => false);
  return statusPromise;
}
/** Tests only. */
export function _resetWaUploadStatus(): void { statusPromise = null; }

const help: React.CSSProperties = { fontSize: 11, color: 'var(--text-tertiary)' };
const bad: React.CSSProperties = { fontSize: 11, color: 'var(--danger, #DC2626)' };
const btn: React.CSSProperties = {
  padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-primary, transparent)',
  color: 'var(--text-primary)', fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
};
const ctrl: React.CSSProperties = {
  padding: '7px 9px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-secondary)',
  color: 'var(--text-primary)', fontSize: 12, width: '100%', boxSizing: 'border-box',
};

export function WaImageUpload({ onUploaded, label = 'Upload image' }: { onUploaded: (url: string) => void; label?: string }) {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    waUploadEnabled().then(v => { if (live) setEnabled(v); });
    return () => { live = false; };
  }, []);
  if (!enabled) return null;

  const pick = async (file: File | undefined) => {
    if (input.current) input.current.value = ''; // the same file can be picked again
    if (!file) return;
    const problem = waImageFileProblem(file);
    if (problem) { setError(problem); return; }
    setBusy(true); setError(null);
    try { onUploaded(await uploadWhatsAppImage(file)); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 4 }}>
      <input ref={input} type="file" accept={WA_IMAGE_TYPES.join(',')} hidden aria-hidden="true" tabIndex={-1}
        data-testid="wa-image-file" onChange={e => pick(e.target.files?.[0])} />
      <button type="button" style={btn} disabled={busy} onClick={() => input.current?.click()}>
        {busy ? 'Uploading…' : label}
      </button>
      {error && <span role="alert" style={bad}>{error}</span>}
    </span>
  );
}

export function WaHeaderImage({ value, onChange }: { value: string | null | undefined; onChange: (url: string | null) => void }) {
  const uid = useId();
  const v = value || '';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
      <label htmlFor={`${uid}-img`} style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', letterSpacing: '0.06em', textTransform: 'uppercase' }}>
        Header image (optional)
      </label>
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
        <div style={{ width: 56, height: 56, flex: '0 0 56px', borderRadius: 8, overflow: 'hidden', background: 'var(--bg-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {isHttpUrl(v)
            ? <img src={v} alt="Header image preview" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            : <span style={{ ...help, textAlign: 'center', padding: 4 }}>Template image</span>}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
            <input id={`${uid}-img`} type="url" style={ctrl} value={v} placeholder="https://… (empty = the template's own image)"
              onChange={e => onChange(e.target.value.trim() ? e.target.value : null)} />
            <WaImageUpload onUploaded={url => onChange(url)} />
            {v && <button type="button" style={btn} onClick={() => onChange(null)}>Clear</button>}
          </div>
          {v && !isHttpUrl(v) && <span style={bad}>Enter a full https:// link.</span>}
          <span style={help}>For templates with an image header. Every recipient gets this image instead of the template&apos;s own. JPEG or PNG, up to 5 MB.</span>
        </div>
      </div>
    </div>
  );
}
