/**
 * The full rendered ChatHead WhatsApp template (header image + body + footer) as HTML — what the
 * eye button shows. Shared by GET /api/v3/chathead/templates/:id/preview and the journey archive,
 * which keeps a copy so an archived journey can still show its message after the template changes.
 *
 * Uses the account/template_content/show endpoint (services/templates/content returns empty for
 * many templates). Session-less as long as both c and app_key are sent.
 */
import type { ChatheadJson } from '../types/routesChathead.js';

const CH_ACCOUNT_BASE = 'https://ser1.chathead.io/apis/v1/account';
const CLIENT = 'rayna';
// ChatHead account app_key — required (alongside c=rayna) by the account/* endpoints. Override via env in prod.
const APP_KEY = process.env.CHATHEAD_APP_KEY || '732f0e1d575de309e168c0d945db9bc8';

export type TemplatePreview = { ok: true; content: string } | { ok: false; error: string };

export async function fetchChatheadTemplatePreview(id: string | number, { timeoutMs = 15_000 } = {}): Promise<TemplatePreview> {
  const r = await fetch(`${CH_ACCOUNT_BASE}/template_content/show`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ c: CLIENT, id: String(id), app_key: APP_KEY, formate: 'html' }).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await r.text();
  // ChatHead answers a JSON error object (e.g. {"status":"error","msg":"Login required"}) when
  // auth is missing/invalid — surface that instead of treating it as content.
  if (body.trim().startsWith('{')) {
    try {
      const j = JSON.parse(body) as ChatheadJson;
      if (j?.status === 'error') return { ok: false, error: j.msg || 'preview unavailable' };
    } catch { /* not JSON — treat as HTML below */ }
  }
  return { ok: true, content: body };
}
