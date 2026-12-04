/**
 * ChatHead v1 API — channels/templates lookup, broadcast send, and ledger reads.
 * Mounted at /api/v3/chathead.
 */
import express from 'express';
import db from '../config/database.js';
import ChatHeadV1Service from '../services/ChatHeadV1Service.js';
import type { Response } from 'express';
import type { QueryRequest } from '../types/routesCommon.js';
import type { ChatheadTemplateBody, ChatheadTemplateButton, ChatheadTemplatePayload, ChatheadJson } from '../types/routesChathead.js';
import type { SendBroadcastResult } from '../types/servicesChatHead.js';
import type { U2ChBroadcastBody, U2ChRegisterBody, U2ChDataFileBody, U2ChTestSendBody, U2DataFileRow } from '../types/u2Routes.js';
import { clampInt } from '../utils/validate.js';
import { buildCarouselCards } from '../utils/waCarousel.js';
import { fetchChatheadTemplatePreview } from '../utils/chatheadTemplatePreview.js';
import { uploadWaImage, waMediaConfig, WA_MEDIA_MAX_BYTES } from '../services/WaMediaService.js';

const router = express.Router();

const CH_BASE = 'https://ser1.chathead.io/apis/v1/services';
const CH_ACCOUNT_BASE = 'https://ser1.chathead.io/apis/v1/account';
const CLIENT  = 'rayna';
// ChatHead account app_key — required (alongside c=rayna) by the account/* endpoints
// that return the full rendered template (header image + body + footer). Session-less
// as long as BOTH c and app_key are sent. Override via env in prod.
const APP_KEY = process.env.CHATHEAD_APP_KEY || '732f0e1d575de309e168c0d945db9bc8';

// GET /api/v3/chathead/channels — passthrough of ChatHead's channel list
router.get('/channels', async (_req, res) => {
  try {
    const r = await fetch(`${CH_BASE}/account/channels/list/?c=${CLIENT}`);
    const j = await r.json() as { data?: unknown[] };
    res.json({ success: true, data: j.data || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// GET /api/v3/chathead/templates?channel=40 — templates for a channel
router.get('/templates', async (req: QueryRequest, res: Response) => {
  const channel = req.query.channel;
  if (!channel) return res.status(400).json({ success: false, error: 'channel is required' });
  try {
    const r = await fetch(`${CH_BASE}/account/templates/list/?c=${CLIENT}&channel=${encodeURIComponent(channel as string)}`);
    const j = await r.json() as { data?: unknown[] };
    res.json({ success: true, data: j.data || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// GET /api/v3/chathead/templates/all?channel=40 — approved templates for the channel PLUS
// recent templates that are not approved yet (pending / rejected / paused).
// ChatHead's templates/list only returns APPROVED templates, and has no call that lists the
// rest, so they are found by ID: any recent ID missing from every channel's approved list,
// plus a short probe above the newest ID, is looked up with templates/status. ChatHead does
// not say which channel an unapproved template belongs to, so those come back as one
// channel-less group. Read-only; the scan is cached for 5 minutes.
const SCAN_WINDOW = parseInt(process.env.WA_TPL_SCAN_WINDOW || '200', 10);
const SCAN_TTL_MS = 5 * 60 * 1000;

/** A template ChatHead's templates/list returns (approved only). */
interface ChTemplateRow { id: string | number; [key: string]: unknown }
/** A recent template that isn't approved yet, found by ID with templates/status. */
interface ChUnapprovedTemplate { id: string; meta_status: string; meta_category: string | null; label?: string }
interface ChListJson extends ChatheadJson { data?: ChTemplateRow[] }
interface ChStatusJson extends ChatheadJson { data?: { meta_status?: string; meta_category?: string | null } }

let _otherTplCache: { at: number; data: ChUnapprovedTemplate[] } | null = null;

const chJson = async <T extends ChatheadJson>(url: string, init?: RequestInit): Promise<T> => {
  const r = await fetch(url, init);
  return parseChatHeadJson((await r.text()).replace(/^\uFEFF/, '')) as T;
};
const tplStatus = (id: number) => chJson<ChStatusJson>(`${CH_BASE}/account/templates/status/index.php?c=${CLIENT}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ c: CLIENT, app_key: APP_KEY, template_id: id }),
}).catch(() => null);
const tplLabel = async (id: string) => {
  try {
    const r = await fetch(`${CH_ACCOUNT_BASE}/template_content/show`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ c: CLIENT, id: String(id), app_key: APP_KEY, formate: 'html' }).toString(),
    });
    const text = (await r.text()).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    return text.startsWith('{') ? '' : text.slice(0, 70);
  } catch { return ''; }
};

async function scanUnapprovedTemplates(): Promise<ChUnapprovedTemplate[]> {
  if (_otherTplCache && Date.now() - _otherTplCache.at < SCAN_TTL_MS) return _otherTplCache.data;
  const { data: channels = [] } = await chJson<ChListJson>(`${CH_BASE}/account/channels/list/?c=${CLIENT}`);
  const lists = await Promise.all(channels.map(ch =>
    chJson<ChListJson>(`${CH_BASE}/account/templates/list/?c=${CLIENT}&channel=${encodeURIComponent(String(ch.id))}`).then(j => j.data || []).catch((): ChTemplateRow[] => [])));
  const approved = new Set(lists.flat().map(t => Number(t.id)));
  const maxId = Math.max(0, ...approved);

  const found: ChUnapprovedTemplate[] = [];
  const check = async (id: number): Promise<boolean> => {
    const s = await tplStatus(id);
    if (s?.status !== 'success' || !s.data) return false;              // deleted / never existed
    found.push({ id: String(id), meta_status: s.data.meta_status || 'UNKNOWN', meta_category: s.data.meta_category || null });
    return true;
  };
  const gaps: number[] = [];
  for (let id = Math.max(1, maxId - SCAN_WINDOW + 1); id <= maxId; id++) if (!approved.has(id)) gaps.push(id);
  await Promise.all(gaps.map(check));
  // Newer than the newest approved one: stop after 3 IDs in a row that don't exist.
  for (let id = maxId + 1, misses = 0; misses < 3 && id <= maxId + 25; id++) misses = (await check(id)) ? 0 : misses + 1;

  const rows = found.filter(t => String(t.meta_status).toUpperCase() !== 'APPROVED');
  await Promise.all(rows.map(async t => { t.label = await tplLabel(t.id); }));
  rows.sort((a, b) => Number(b.id) - Number(a.id));
  _otherTplCache = { at: Date.now(), data: rows };
  return rows;
}

router.get('/templates/all', async (req: QueryRequest, res: Response) => {
  const channel = req.query.channel;
  if (!channel) return res.status(400).json({ success: false, error: 'channel is required' });
  try {
    if (req.query.refresh === '1') _otherTplCache = null;
    const [list, other] = await Promise.all([
      chJson<ChListJson>(`${CH_BASE}/account/templates/list/?c=${CLIENT}&channel=${encodeURIComponent(channel as string)}`),
      scanUnapprovedTemplates(),
    ]);
    const approved = (list.data || []).map(t => ({ ...t, meta_status: 'APPROVED' }));
    res.json({ success: true, data: { approved, other } });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// GET /api/v3/chathead/templates/:id/details — account/templates/get, normalised: format,
// body vars and (carousel) every card's image / body / buttons. The journey editor uses it
// to show a carousel's cards; mediaIsUrl=false means ChatHead only has a Meta upload handle
// for that card, so the node needs its own image URL.
router.get('/templates/:id/details', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^\d+$/.test(id)) return res.status(400).json({ success: false, error: 'template id must be numeric' });
  try {
    res.json({ success: true, data: await ChatHeadV1Service.fetchTemplateDetails(id) });
  } catch (err) {
    res.status(502).json({ success: false, error: (err as Error).message });
  }
});

// GET /api/v3/chathead/media/status — whether image upload is switched on, so the journey
// editor shows its Upload buttons only when an upload can actually succeed.
router.get('/media/status', (_req, res) => {
  const cfg = waMediaConfig();
  res.json({ success: true, data: { enabled: cfg.enabled, maxBytes: WA_MEDIA_MAX_BYTES, types: ['image/jpeg', 'image/png'], ...(cfg.enabled ? {} : { reason: cfg.reason }) } });
});

// POST /api/v3/chathead/media/upload — the image file as the raw request body (any
// Content-Type; the real type is read from the file). JPEG/PNG up to 5 MB → { url } in the
// public WhatsApp media folder on S3. The limit here is a little above 5 MB so an oversized
// file gets the service's readable message, not the parser's.
router.post('/media/upload',
  express.raw({ type: () => true, limit: WA_MEDIA_MAX_BYTES + 512 * 1024 }),
  async (req, res) => {
    try {
      const r = await uploadWaImage(req.body);
      if (!r.ok) return res.status(r.status).json({ success: false, error: r.error });
      res.json({ success: true, data: { url: r.url, contentType: r.contentType, bytes: r.bytes } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

// GET /api/v3/chathead/templates/:id/preview — full rendered template HTML
// (header image + body + footer); see utils/chatheadTemplatePreview.
router.get('/templates/:id/preview', async (req, res) => {
  try {
    const p = await fetchChatheadTemplatePreview(req.params.id);
    if (!p.ok) return res.json({ success: false, error: p.error, data: { content: '', bytes: 0 } });
    res.json({ success: true, data: { content: p.content, bytes: p.content.length } });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// POST /api/v3/chathead/broadcasts — fire a broadcast via ChatHeadV1Service
//
// Body: { contacts[]?, dataFileId?, channelId, templateId, name, sendTime?, filename? }
// Either contacts[] (build new file + upload + send) OR dataFileId (reuse existing).
router.post('/broadcasts', async (req, res) => {
  const {
    contacts, dataFileId, filename, channelId, channelName,
    templateId, templateName, name, sendTime,
  } = req.body as U2ChBroadcastBody | undefined || {} as U2ChBroadcastBody;

  if (!channelId)  return res.status(400).json({ success: false, error: 'channelId required' });
  if (!templateId) return res.status(400).json({ success: false, error: 'templateId required' });
  if (!name)       return res.status(400).json({ success: false, error: 'name required' });

  const useExisting = !!dataFileId;
  if (!useExisting && (!Array.isArray(contacts) || !contacts.length)) {
    return res.status(400).json({ success: false, error: 'contacts[] or dataFileId required' });
  }

  const when = sendTime ? new Date(sendTime) : new Date(Date.now() + 2 * 60 * 1000);
  if (Number.isNaN(when.getTime())) return res.status(400).json({ success: false, error: 'sendTime must be a valid date/time' });

  try {
    let result: (SendBroadcastResult & { reused?: boolean }) | undefined;
    if (useExisting) {
      // Look up the existing data file, skip build/upload
      const { rows: [row] } = await db.query<U2DataFileRow>(
        'SELECT id, filename, chathead_filename FROM data_files WHERE id = $1', [dataFileId]
      );
      if (!row) return res.status(404).json({ success: false, error: `data_file ${dataFileId} not found` });
      if (!row.chathead_filename) {
        return res.status(400).json({
          success: false,
          error: `data_file ${dataFileId} has no chathead_filename — upload was never confirmed by ChatHead. Re-upload first.`,
        });
      }
      const broadcast = await ChatHeadV1Service.createBroadcast({
        dataFileId:   row.id,
        dataFilename: row.chathead_filename,         // ← what ChatHead returned at upload time
        channelId:    Number(channelId), channelName,
        templateId:   Number(templateId), templateName,
        name,
        sendTime: when,
      });
      result = { success: broadcast.status !== 'failed', broadcast, dataFileId: row.id, reused: true };
    } else {
      result = await ChatHeadV1Service.sendBroadcast({
        contacts,
        filename: filename || `wa-${Date.now()}.data`,
        channelId:    Number(channelId), channelName,
        templateId:   Number(templateId), templateName,
        name,
        sendTime: when,
      });
    }
    res.json({ success: result.success, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// POST /api/v3/chathead/data-files/register
// FE uploads to ChatHead directly (browser → /broadcast/data/add/index.php) and
// then calls this endpoint to record the result in our data_files ledger. The FE
// passes both the user's logical `filename` and the `chatheadFilename` returned
// by ChatHead (data.name from upload response — usually timestamp-prefixed like
// `1780488210ak_test.data`).
router.post('/data-files/register', async (req, res) => {
  const { filename, chatheadFilename, contacts, fileBytes, uploadResponse, notes } = req.body as U2ChRegisterBody | undefined || {};
  if (!filename || !filename.endsWith('.data')) {
    return res.status(400).json({ success: false, error: 'filename ending in .data is required' });
  }
  if (!chatheadFilename) {
    return res.status(400).json({ success: false, error: 'chatheadFilename (data.name from ChatHead upload) is required' });
  }
  if (!Array.isArray(contacts) || !contacts.length) {
    return res.status(400).json({ success: false, error: 'contacts[] is required' });
  }
  try {
    const { rows: [row] } = await db.query<{ id: number; filename: string; chathead_filename: string | null; contact_count: number; upload_status: string; uploaded_at: Date | null }>(
      `INSERT INTO data_files (filename, chathead_filename, contact_count, contacts, file_bytes,
                               upload_status, upload_response, uploaded_at, notes)
       VALUES ($1, $2, $3, $4::jsonb, $5, 'uploaded', $6, NOW(), $7)
       ON CONFLICT (filename) DO UPDATE SET
         chathead_filename = EXCLUDED.chathead_filename,
         contact_count     = EXCLUDED.contact_count,
         contacts          = EXCLUDED.contacts,
         file_bytes        = EXCLUDED.file_bytes,
         upload_status     = EXCLUDED.upload_status,
         upload_response   = EXCLUDED.upload_response,
         uploaded_at       = EXCLUDED.uploaded_at,
         notes             = EXCLUDED.notes
       RETURNING id, filename, chathead_filename, contact_count, upload_status, uploaded_at`,
      [filename, chatheadFilename, contacts.length, JSON.stringify(contacts), fileBytes ?? null,
       JSON.stringify(uploadResponse ?? null), notes ?? null]
    );
    res.json({ success: true, data: row });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// POST /api/v3/chathead/data-files — build + upload a .data file via NODE (legacy / fallback)
//   ⚠️ Known to silently drop files with non-`sample.data` filenames.
//   Prefer the browser-XHR upload + /data-files/register flow.
router.post('/data-files', async (req, res) => {
  const { contacts, filename } = req.body as U2ChDataFileBody | undefined || {};
  if (!Array.isArray(contacts) || !contacts.length) {
    return res.status(400).json({ success: false, error: 'contacts[] is required' });
  }
  try {
    const dataFile = await ChatHeadV1Service.buildAndSaveDataFile(
      contacts,
      filename || `wa-${Date.now()}.data`,
    );
    const upload = await ChatHeadV1Service.uploadDataFile(dataFile);
    res.json({
      success: upload.ok,
      data: {
        id:           dataFile.id,
        filename:     dataFile.filename,
        contactCount: contacts.length,
        upload,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// GET /api/v3/chathead/broadcasts — list our historic broadcasts (joined with data_files)
router.get('/broadcasts', async (req, res) => {
  const limit = clampInt(req.query.limit, 50, 200);
  try {
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT b.id, b.name, b.channel_id, b.channel_name, b.template_id, b.template_name,
              b.subject, b.send_time, b.status, b.chathead_broadcast_id,
              b.response_payload->>'msg' AS chathead_msg,
              b.fired_at, b.notes,
              d.id                AS data_file_id,
              d.filename          AS data_filename,
              d.chathead_filename AS chathead_filename,
              d.contact_count
         FROM chathead_broadcasts b
         LEFT JOIN data_files d ON d.id = b.data_file_id
        ORDER BY b.id DESC
        LIMIT $1`, [limit]);
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// GET /api/v3/chathead/data-files — list our uploaded .data files
router.get('/data-files', async (req, res) => {
  const limit = clampInt(req.query.limit, 50, 200);
  try {
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT id, filename, contact_count, file_bytes, upload_status, uploaded_at, created_at
         FROM data_files ORDER BY id DESC LIMIT $1`, [limit]);
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// POST /api/v3/chathead/test-send — send a WhatsApp template to ONE test number.
// Mirrors the email "Test Send": builds a 1-recipient broadcast, fires it, and records
// an independent whatsapp_send_log row. Each call is fully self-contained — a failure,
// retry, or delay here can never affect any other send.
// Body: { phone, name?, channelId, channelName?, templateId, templateName? }
router.post('/test-send', async (req, res) => {
  const { phone, name, channelId, channelName, templateId, templateName } = req.body as U2ChTestSendBody | undefined || {};
  const digits = String(phone || '').replace(/^\+/, '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(digits)) return res.status(400).json({ success: false, error: 'valid phone required (10-15 digits, no +)' });
  if (!channelId)  return res.status(400).json({ success: false, error: 'channelId required' });
  if (!templateId) return res.status(400).json({ success: false, error: 'templateId required' });

  // Best-effort contact identity (stays null for ad-hoc numbers not in unified_contacts).
  let unifiedId: number | null = null;
  try {
    const { rows: [c] } = await db.query<{ id: number }>(
      `SELECT id FROM unified_contacts
        WHERE regexp_replace(COALESCE(mobile, ''),        '\\D', '', 'g') = $1
           OR regexp_replace(COALESCE(actual_mobile, ''), '\\D', '', 'g') = $1
        LIMIT 1`, [digits]);
    unifiedId = c?.id ?? null;
  } catch { /* identity is optional */ }

  const when = new Date(Date.now() + 60 * 1000); // ~1 min out (ChatHead schedules broadcasts)
  let result: Partial<SendBroadcastResult> | undefined;
  try {
    result = await ChatHeadV1Service.sendBroadcast(<Parameters<typeof ChatHeadV1Service.sendBroadcast>[0]>{
      contacts:     [{ phone: digits, name: name || '' }],
      channelId:    parseInt(channelId),
      channelName:  channelName || null,
      templateId:   parseInt(templateId),
      templateName: templateName || null,
      name:         `test-send ${digits}`,
      sendTime:     when,
    });
  } catch (err) {
    result = { success: false, error: (err as Error).message };
  }

  // Independent per-message log. A logging failure must never fail the send.
  try {
    const status = result?.success ? 'sent' : 'failed';
    await db.query(
      `INSERT INTO whatsapp_send_log
         (unified_id, phone, contact_name, channel_id, template_id, template_name,
          broadcast_id, external_id, status, source, error, sent_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'test-send',$10,
               CASE WHEN $9 <> 'failed' THEN NOW() ELSE NULL END)`,
      [
        unifiedId, digits, name || null, parseInt(channelId), parseInt(templateId), templateName || null,
        result?.broadcast?.id ?? null,
        result?.broadcast?.chatheadBroadcastId != null ? String(result.broadcast.chatheadBroadcastId) : null,
        status,
        result?.success ? null : String(result?.error || JSON.stringify(result?.broadcast?.raw || 'unknown')).slice(0, 500),
      ]
    );
  } catch (logErr) {
    console.warn('[chathead/test-send] log write failed:', (logErr as Error).message);
  }

  res.json({ success: !!result?.success, data: { phone: digits, unifiedId, result } });
});

// ── WhatsApp delivery sync — pull ChatHead delivery stats into our tables ──
// POST /broadcasts/:id/sync-delivery  → sync one broadcast now (on-demand refresh)
router.post('/broadcasts/:id/sync-delivery', async (req, res) => {
  try {
    const { syncBroadcast } = await import('../services/WhatsAppDeliverySync.js');
    const r = await syncBroadcast(req.params.id);
    res.json({ success: true, data: r });
  } catch (err) { res.status(500).json({ success: false, error: (err as Error).message }); }
});

// POST /broadcasts/sync-delivery  → sync all not-yet-finished broadcasts (same as the cron)
router.post('/broadcasts/sync-delivery', async (_req, res) => {
  try {
    const { syncPending } = await import('../services/WhatsAppDeliverySync.js');
    const r = await syncPending();
    res.json({ success: true, data: r });
  } catch (err) { res.status(500).json({ success: false, error: (err as Error).message }); }
});

// POST /api/v3/chathead/templates/create — submit a NEW WhatsApp template to ChatHead → Meta.
// Body accepts the full template shape (see ChatHead docs). We validate the enums, forward to
// account/templates/add with c=rayna + app_key (session-less), and return ChatHead's response
// ({ template_id, meta_id, meta_status } on success, or { status:'error', msg } on failure).
// ChatHead's PHP sometimes prepends deprecation warnings/notices to the JSON body
// (e.g. "Deprecated: mysqli_real_escape_string()... {"status":"error",...}"). Extract the
// JSON object even when noise precedes it, so we surface the real status/msg.
function parseChatHeadJson(raw: string): ChatheadJson {
  if (!raw) return { status: 'error', msg: 'empty response from ChatHead' };
  try { return JSON.parse(raw) as ChatheadJson; } catch { /* fall through */ }
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)) as ChatheadJson; } catch { /* fall through */ }
  }
  return { status: 'error', msg: `ChatHead returned a non-JSON response (${raw.slice(0, 200)})` };
}

const TPL_CATEGORIES: (string | undefined)[] = ['utility', 'marketing', 'authentication'];
const TPL_FORMATS: (string | undefined)[]    = ['text', 'media_image', 'media_document', 'media_video', 'carousel'];
const BTN_TYPES: (string | undefined)[]      = ['quick_reply', 'call_to_action', 'url_dynamic', 'OTP'];

router.post('/templates/create', async (req: QueryRequest<ChatheadTemplateBody | undefined>, res: Response) => {
  try {
    const b: ChatheadTemplateBody = req.body || {};
    // ── validation of every type/enum ──
    if (!b.channel)                                return res.status(400).json({ success: false, error: 'channel is required' });
    if (!b.name || !/^[a-z0-9_]+$/.test(b.name))   return res.status(400).json({ success: false, error: 'name is required (lowercase letters, digits, underscores only)' });
    if (!TPL_CATEGORIES.includes(b.category))      return res.status(400).json({ success: false, error: `category must be one of: ${TPL_CATEGORIES.join(', ')}` });

    const isAuth = b.category === 'authentication';
    // Carousel: media + buttons live on the cards (utils/waCarousel.js), not at the top level.
    const isCarousel = !isAuth && b.formate === 'carousel';
    if (!isAuth) {
      if (!TPL_FORMATS.includes(b.formate))        return res.status(400).json({ success: false, error: `formate must be one of: ${TPL_FORMATS.join(', ')}` });
      if (!b.body || !String(b.body).trim())       return res.status(400).json({ success: false, error: 'body is required' });
      if (!isCarousel && b.formate !== 'text' && !b.media_file) return res.status(400).json({ success: false, error: `media_file (URL) is required for formate=${b.formate}` });
    }

    // buttons — validate each by its type/sub_type/otp_type; trim stray whitespace in value/text
    const buttons: ChatheadTemplateButton[] = (Array.isArray(b.buttons) ? b.buttons : []).map((btn: ChatheadTemplateButton) => ({
      ...btn,
      value: typeof btn.value === 'string' ? btn.value.trim() : btn.value,
      text:  typeof btn.text  === 'string' ? btn.text.trim()  : btn.text,
      example: typeof btn.example === 'string' ? btn.example.trim() : btn.example,
    }));
    for (const btn of buttons) {
      if (!BTN_TYPES.includes(btn.type))           return res.status(400).json({ success: false, error: `button.type must be one of: ${BTN_TYPES.join(', ')}` });
      if (btn.type === 'OTP') {
        if (btn.otp_type && btn.otp_type !== 'COPY_CODE') return res.status(400).json({ success: false, error: 'OTP button otp_type must be COPY_CODE' });
      } else if (btn.type === 'quick_reply') {
        if (!btn.value)                            return res.status(400).json({ success: false, error: 'quick_reply button needs a value (label)' });
      } else { // call_to_action | url_dynamic
        if (!['url', 'phone'].includes(btn.sub_type as string)) return res.status(400).json({ success: false, error: `button.sub_type must be url or phone (got ${btn.sub_type})` });
        if (!btn.value || !btn.text)               return res.status(400).json({ success: false, error: `${btn.type} button needs value + text` });
        if (btn.type === 'url_dynamic') {
          if (!/\{\{\s*1\s*\}\}/.test(btn.value))  return res.status(400).json({ success: false, error: 'url_dynamic value must contain the {{1}} placeholder' });
          if (!btn.example)                        return res.status(400).json({ success: false, error: 'url_dynamic button needs a non-empty example value for {{1}} (e.g. booking/123)' });
        }
      }
    }

    // ChatHead's `content` column is utf8 (3-byte) and can't store 4-byte emoji — MySQL rejects
    // them ("Incorrect string value: '\xF0\x9F...'"). Strip astral-plane chars (emoji) from the
    // text fields before sending, and collapse the leftover double-spaces. Flag if we removed any.
    let emojiRemoved = false;
    const stripEmoji = <T,>(s: T | string): T | string => {
      if (typeof s !== 'string') return s;
      // Strips single emoji code points (incl. variation selectors + ZWJ) one by one — intended.
      // eslint-disable-next-line no-misleading-character-class
      const out = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{1F1E6}-\u{1F1FF}\u{200D}]/gu, '');
      if (out !== s) emojiRemoved = true;
      return out.replace(/[ \t]{2,}/g, ' ').replace(/ +\n/g, '\n').replace(/\n +/g, '\n').trim();
    };

    // ── build the exact payload ChatHead expects ──
    const payload: ChatheadTemplatePayload = { c: CLIENT, app_key: APP_KEY, channel: parseInt(b.channel as string), name: b.name, category: b.category };
    if (isAuth) {
      payload.add_security_recommendation = b.add_security_recommendation === true;
      if (b.code_expiration_minutes != null) payload.code_expiration_minutes = parseInt(b.code_expiration_minutes as string);
      payload.buttons = buttons.length ? buttons : [{ type: 'OTP', otp_type: 'COPY_CODE' }];
    } else {
      payload.formate = b.formate;
      payload.body = stripEmoji(b.body);
      if (b.body_examples && typeof b.body_examples === 'object') payload.body_examples = b.body_examples;
      if (isCarousel) {
        const built = buildCarouselCards(b, stripEmoji);
        if (built.error !== undefined) return res.status(400).json({ success: false, error: built.error });
        payload.cards = built.cards;
      } else {
        if (b.footer_text) payload.footer_text = stripEmoji(b.footer_text);
        if (b.formate !== 'text') payload.media_file = b.media_file;
        if (buttons.length) payload.buttons = buttons.map(bt => ({ ...bt, ...(bt.text ? { text: stripEmoji(bt.text) } : {}) }));
      }
    }

    // URL MUST end in /index.php — otherwise ChatHead 200s with an empty body (silent drop).
    const r = await fetch(`${CH_BASE}/account/templates/add/index.php?c=${CLIENT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const raw = await r.text();
    const j = parseChatHeadJson(raw);
    if (j?.status === 'success') return res.json({ success: true, data: j.data, msg: j.msg, emojiRemoved });
    return res.status(400).json({ success: false, error: j?.msg || 'template submission failed', raw: j });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// POST /api/v3/chathead/templates/status — { template_id } → Meta review status
router.post('/templates/status', async (req, res) => {
  const templateId = (req.body as { template_id?: string | number } | undefined)?.template_id;
  if (!templateId) return res.status(400).json({ success: false, error: 'template_id is required' });
  try {
    const r = await fetch(`${CH_BASE}/account/templates/status/index.php?c=${CLIENT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ c: CLIENT, app_key: APP_KEY, template_id: templateId }),
    });
    const raw = await r.text();
    const j = parseChatHeadJson(raw);
    if (j?.status === 'success') return res.json({ success: true, data: j.data });
    return res.status(404).json({ success: false, error: j?.msg || 'status unavailable' });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

export default router;
