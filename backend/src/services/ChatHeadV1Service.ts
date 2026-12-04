/**
 * ChatHeadV1Service
 *
 * Wraps the 3-step ChatHead v1 broadcast send:
 *   1. buildAndSaveDataFile(contacts)  → row in data_files, returns { id, filename, content }
 *   2. uploadDataFile(dataFileRow)      → POST /broadcast/data/add/   (Filedata + client=rayna)
 *   3. createBroadcast({...})           → GET  /broadcast/add/        (returns broadcast row)
 *
 * Both writes (data_files row + chathead_broadcasts row) are recorded so we can
 * audit and replay even though ChatHead's API returns minimal feedback.
 *
 * .data file format (NDJSON, CRLF line endings):
 *   {"id":"1","d":"919019533772","name":"Akshith"}\r\n
 *   {"id":"2","d":"918412014471","name":"Malik"}\r\n
 * A carousel template carries one image per card instead of the header `img`, numbered
 * from 0, plus c{i}_{j}_url for each url_dynamic button j on card i:
 *   {"id":"1","d":"918412014471","name":"Malik","c0_media":"https://…","c1_media":"https://…"}\r\n
 */
import db from '../config/database.js';
import type { BuildDataFileOptions, CarouselSpec, ChatHeadSingleSendArgs, ChatHeadSingleSendResult, ChatHeadContact, ChatHeadDataFile, ChatHeadUploadResult, ChatHeadV1Response, CreateBroadcastArgs, CreateBroadcastResult, SendBroadcastArgs, SendBroadcastResult, WaTemplateDetails } from '../types/servicesChatHead.js';
import { isHttpUrl, normalizeTemplateDetails, relativeUrl } from '../utils/waCarousel.js';

const BASE = 'https://ser1.chathead.io/apis/v1/services';
const ACCOUNT_BASE = 'https://ser1.chathead.io/apis/v1/account';
const CLIENT = 'rayna';
// Required (with c=rayna) by the account/* endpoints that return the rendered template.
const APP_KEY = process.env.CHATHEAD_APP_KEY || '732f0e1d575de309e168c0d945db9bc8';

// Header-media key in a .data record. ChatHead binds the template's header image from `img`;
// a row without it renders the template's own header (when the template has one baked in) or
// fails outright (when the template's header is an empty variable slot).
const MEDIA_KEY = 'img';
// Carousel card i binds its header from `c{i}_media` and its url_dynamic button j from
// `c{i}_{j}_url` — both numbered from 0 (the shape ChatHead accepted in our carousel tests).
const cardMediaKey = (i: number): string => `c${i}_media`;
const cardUrlKey   = (i: number, j: number): string => `c${i}_${j}_url`;

/** `cardMedia` (image list) is shorthand for a carousel whose buttons are all static. */
function toCarouselSpec(carousel: CarouselSpec | null | undefined, cardMedia: string[] | null | undefined): CarouselSpec | null {
  if (carousel && Array.isArray(carousel.cards) && carousel.cards.length) return carousel;
  if (Array.isArray(cardMedia) && cardMedia.length) return { cards: cardMedia.map(media => ({ media, urls: [] })), vars: [] };
  return null;
}

// Last-resort header image, used only when the row has none AND the template has none.
// WhatsApp rejects a template whose header media is empty or unreachable.
const WA_DEFAULT_IMG = process.env.WA_DEFAULT_IMG
  || `${(process.env.PUBLIC_SITE_URL || 'https://www.raynatours.com').replace(/\/+$/, '')}/rayna-og.jpg`;

const blank = (v: unknown): boolean => v == null || String(v).trim() === '';

// templateId → { url, at }. Template media changes only when the template is re-approved,
// so a short TTL keeps a bulk send to one lookup without pinning a stale image forever.
const _mediaCache = new Map<string, { url: string | null; at: number }>();
const MEDIA_TTL_MS = 10 * 60 * 1000;

// templateId → templates/get result. Only successful lookups are cached, so a ChatHead
// outage is retried on the next send instead of being remembered for 10 minutes.
const _detailsCache = new Map<string, { details: WaTemplateDetails; at: number }>();

// Single-send base; the channel's WhatsApp number is appended as the next path segment.
const SINGLE_SEND_BASE = (process.env.WA_SINGLE_SEND_BASE || 'https://www.chathead.io/apis/send/').replace(/\/?$/, '/');

// Upload contract (verified 2026-06-03 against the official Postman collection):
//   • URL must end in /index.php — without it, the request 200s with empty body
//     and the file is silently dropped (this caused our earlier `Valid data`
//     loop and the misdiagnosis that only sample.data worked).
//   • Form field is `c` (account identifier), NOT `client`.
//   • Response: { status: "success", msg: "File uploaded!", data: { name } }
//     where `name` is timestamp-prefixed (e.g. `1780487805ak_test.data`).
//     That returned name is what must be passed to /broadcast/add/?data_file=…
const UPLOAD_URL = `${BASE}/broadcast/data/add/index.php`;

export class ChatHeadV1Service {

  // ── Template default header image ──────────────────────────────────────

  /**
   * The template's own header image, as ChatHead renders it.
   *
   * Templates fall into two shapes: one with the artwork baked into the header
   * (the rendered preview carries an <img>), and one whose header is an empty
   * variable slot the .data file must fill. This returns the baked-in URL for
   * the first and null for the second, so callers can tell "the template has a
   * default" from "the template needs one".
   *
   * Never throws — a lookup failure degrades to null so a broadcast is not lost
   * over a missing image.
   *
   */
  static async fetchTemplateMedia(templateId: number | string | null | undefined): Promise<string | null> {
    if (templateId == null || templateId === '') return null;
    const key = String(templateId);
    const hit = _mediaCache.get(key);
    if (hit && Date.now() - hit.at < MEDIA_TTL_MS) return hit.url;

    let url: string | null = null;
    try {
      const res = await fetch(`${ACCOUNT_BASE}/template_content/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ c: CLIENT, id: key, app_key: APP_KEY, formate: 'html' }).toString(),
      });
      const body = await res.text();
      // An auth/lookup failure comes back as a JSON error object, not HTML.
      if (!body.trim().startsWith('{')) {
        const m = body.match(/<img\b[^>]*\bsrc=["']([^"']+)["']/i);
        if (m && /^https?:\/\//i.test(m[1])) url = m[1];
      }
    } catch { /* leave null — caller falls back */ }

    _mediaCache.set(key, { url, at: Date.now() });
    return url;
  }

  // ── Template details (templates/get) ────────────────────────────────────

  /**
   * The template as ChatHead's account/templates/get returns it: format, body variables and,
   * for a carousel, every card's image, body and buttons. Cached 10 min per template.
   * Throws when ChatHead can't be reached or doesn't know the template — callers decide
   * whether that means "retry later" or "fall back".
   */
  static async fetchTemplateDetails(templateId: number | string): Promise<WaTemplateDetails> {
    const key = String(templateId);
    const hit = _detailsCache.get(key);
    if (hit && Date.now() - hit.at < MEDIA_TTL_MS) return hit.details;

    const res = await fetch(`${BASE}/account/templates/get/?c=${CLIENT}&template_id=${encodeURIComponent(key)}`);
    const raw = (await res.text()).replace(/^\uFEFF/, '');
    // ChatHead's PHP can prepend deprecation notices — take the JSON object out of the body.
    const start = raw.indexOf('{'), end = raw.lastIndexOf('}');
    type TemplateGetResponse = { status?: string; msg?: string; data?: Record<string, unknown> };
    let j: TemplateGetResponse | null = null;
    try { j = start >= 0 && end > start ? JSON.parse(raw.slice(start, end + 1)) as TemplateGetResponse : null; } catch { j = null; }
    if (j?.status !== 'success' || !j.data) {
      throw new Error(`templates/get ${key}: ${j?.msg || `unexpected response (HTTP ${res.status})`}`);
    }
    const details = normalizeTemplateDetails(j.data);
    _detailsCache.set(key, { details, at: Date.now() });
    return details;
  }

  // ── Single send (one recipient) ─────────────────────────────────────────

  /**
   * ChatHead's single-send endpoint — the same one the OTP path uses (giveaway/otpSend.ts):
   *   GET https://www.chathead.io/apis/send/<channel number>/?destination&type=template
   *       &template_name=<template_code>&template_vars[]=…&template_button_vars[]=…
   * Quirks (verified on the OTP path): GET only (a POST returns an empty 200 and sends
   * nothing), the channel is the number in the path, the reply is BOM-prefixed, and an empty
   * 200 is a failure, not a success. Never throws.
   */
  static async sendSingle({ number, phone, templateCode, templateVars = [], buttonVars = [] }: ChatHeadSingleSendArgs): Promise<ChatHeadSingleSendResult> {
    const dest = String(phone || '').replace(/\D/g, '');
    if (dest.length < 10) return { ok: false, error: `invalid_phone:${dest.length}_digits` };
    if (!number || !templateCode) return { ok: false, error: 'missing_number_or_template' };

    const qs = new URLSearchParams();
    qs.append('destination', dest);
    qs.append('type', 'template');
    qs.append('template_name', templateCode);
    for (const v of templateVars) qs.append('template_vars[]', String(v));
    for (const v of buttonVars) qs.append('template_button_vars[]', String(v));

    try {
      const res  = await fetch(`${SINGLE_SEND_BASE}${encodeURIComponent(number)}/?${qs.toString()}`, { signal: AbortSignal.timeout(15000) });
      const body = (await res.text()).replace(/^\uFEFF/, '');
      if (!body.trim()) return { ok: false, error: 'empty_response' };
      const start = body.indexOf('{'), end = body.lastIndexOf('}');
      type SingleSendResponse = { status?: string; msg?: string; data?: { message_id?: string } };
      let j: SingleSendResponse | null = null;
      try { j = start >= 0 && end > start ? JSON.parse(body.slice(start, end + 1)) as SingleSendResponse : null; } catch { j = null; }
      if (!j) return { ok: false, error: `unparseable:${body.slice(0, 120)}` };
      if (j.status === 'success') return { ok: true, wamid: j.data?.message_id || null };
      return { ok: false, error: j.msg || 'send_failed' };
    } catch (e) {
      return { ok: false, error: `fetch_failed:${(e as Error).message}` };
    }
  }

  /** Test hook — forget cached template lookups. */
  static _clearTemplateCaches(): void { _detailsCache.clear(); _mediaCache.clear(); }

  // ── Step 1: build NDJSON + persist to data_files ────────────────────────

  /**
   * `opts`: a bare string stays supported as the filename (original signature).
   *        `defaultMedia` fills `img` on any row that doesn't carry one — pass the
   *        template's own header image so a row missing it still renders the
   *        artwork the template was approved with, rather than nothing.
   *        `carousel` (or the `cardMedia` image list) marks a carousel: card i's image fills
   *        `c{i}_media`, each url_dynamic button fills `c{i}_{j}_url`, and the single-header
   *        `img` is not added.
   *        `headerMedia` (the node's own header image, an http link) is set as `img` on every
   *        row, over the row's own value and the template's — not used for a carousel.
   */
  static async buildAndSaveDataFile(contacts: ChatHeadContact[], opts: string | BuildDataFileOptions | null = null): Promise<ChatHeadDataFile> {
    if (!Array.isArray(contacts) || !contacts.length) {
      throw new Error('buildAndSaveDataFile: contacts must be a non-empty array');
    }
    const { filename = null, defaultMedia = null, headerMedia = null, cardMedia = null, carousel = null }: BuildDataFileOptions =
      (typeof opts === 'string' || opts == null) ? { filename: opts } : opts;

    // Node image → row image → template's own header image → global fallback. Only the last
    // is generic; the template's keeps each template looking like itself.
    const forcedMedia = isHttpUrl(headerMedia) ? String(headerMedia).trim() : null;
    const fallbackMedia = !blank(defaultMedia) ? String(defaultMedia).trim() : WA_DEFAULT_IMG;
    const spec = toCarouselSpec(carousel, cardMedia);
    let mediaFilled = 0;
    let cardMediaFilled = 0;

    const cleaned = contacts.map((c, i) => {
      // Extra per-recipient template variables (item_name, item_image, cta_url, img, …)
      // resolved upstream via placeholderResolver so ChatHead can bind them to the
      // template's {{key}} placeholders. id/d always win; name falls back to the resolved
      // vars.name (USER_NAME || USER_FIRST_NAME) when no explicit contact name was passed.
      const vars: Record<string, unknown> = (c.vars && typeof c.vars === 'object') ? c.vars : {};
      const row: Record<string, unknown> & { id: string; d: string } = {
        ...vars,
        id:   String(i + 1),
        // Strip human formatting BEFORE the leading +, not after: " +971505671946"
        // (a stored number with a leading space) otherwise keeps its + and fails the
        // digits-only check below — which throws and loses the whole chunk, not one row.
        d:    String(c.phone || '').replace(/[\s\-().]/g, '').replace(/^\+/, ''),
        name: (c.name && String(c.name).trim()) ? c.name : (vars.name || ''),
      };
      if (spec) {
        // Carousel rows carry only what the template binds: id, d, name, then per card
        // c{i}_media and c{i}_{j}_url (url_dynamic buttons only), then the template's own body
        // variables. No img / 0_url / resolver keys. A row's own value wins over the card's.
        const carouselRow: Record<string, unknown> & { id: string; d: string } = { id: row.id, d: row.d, name: row.name };
        spec.cards.forEach((card, ci) => {
          const mKey = cardMediaKey(ci);
          if (isHttpUrl(vars[mKey])) carouselRow[mKey] = String(vars[mKey]).trim();
          else if (!blank(card.media)) { carouselRow[mKey] = String(card.media).trim(); cardMediaFilled++; }
          (card.urls || []).forEach((suffix, bj) => {
            if (suffix == null) return;                        // static button — nothing to bind
            const uKey = cardUrlKey(ci, bj);
            carouselRow[uKey] = !blank(vars[uKey]) ? relativeUrl(vars[uKey]) : suffix;
          });
        });
        for (const v of spec.vars || []) if (!blank(vars[v])) carouselRow[v] = String(vars[v]).trim();
        return carouselRow;
      }
      // Header media is compulsory: WhatsApp rejects a media template whose header
      // resolves to empty. A row that omits it inherits the template's own image.
      if (forcedMedia) {
        row[MEDIA_KEY] = forcedMedia;
      } else if (blank(row[MEDIA_KEY])) {
        row[MEDIA_KEY] = fallbackMedia;
        mediaFilled++;
      }
      return row;
    });
    if (spec) {
      // Every card's header is compulsory — WhatsApp rejects the broadcast otherwise.
      const missing = spec.cards.findIndex((_, ci) => cleaned.some(r => !isHttpUrl(r[cardMediaKey(ci)])));
      if (missing >= 0) throw new Error(`buildAndSaveDataFile: carousel card ${missing} has no image URL`);
    }
    if (cleaned.some(r => !/^\d{10,15}$/.test(r.d))) {
      throw new Error('buildAndSaveDataFile: every contact needs a valid phone (10-15 digits, no +)');
    }

    const content = cleaned.map(r => JSON.stringify(r)).join('\r\n') + '\r\n';
    const name    = filename || `auto-${Date.now()}.data`;
    if (!name.endsWith('.data')) {
      throw new Error('filename must end with .data — ChatHead rejects other extensions');
    }

    const { rows: [row] } = await db.query<{ id: number; filename: string }>(
      `INSERT INTO data_files (filename, contact_count, contacts, file_bytes, upload_status)
       VALUES ($1, $2, $3::jsonb, $4, 'pending')
       RETURNING id, filename`,
      [name, cleaned.length, JSON.stringify(cleaned), Buffer.byteLength(content, 'utf8')]
    );
    if (mediaFilled) {
      console.log(`[chathead] data file ${row.filename}: filled ${MEDIA_KEY} on ${mediaFilled}/${cleaned.length} row(s) → ${fallbackMedia}`);
    }
    if (cardMediaFilled) {
      console.log(`[chathead] data file ${row.filename}: carousel — filled ${cardMediaFilled} card image(s) across ${cleaned.length} row(s), ${spec?.cards.length} card(s)`);
    }
    return { id: row.id, filename: row.filename, content, mediaFilled, cardMediaFilled };
  }

  // ── Step 2: upload to ChatHead ─────────────────────────────────────────

  static async uploadDataFile({ id, filename, content }: ChatHeadDataFile): Promise<ChatHeadUploadResult> {
    const form = new FormData();
    const blob = new Blob([content], { type: 'application/octet-stream' });
    form.append('Filedata', blob, filename);
    form.append('c', CLIENT);                       // ← field is `c`, not `client`

    let resBody = '';
    let parsed: ChatHeadV1Response | null = null;
    let chatheadFilename: string | null = null;
    let status = 'failed';

    try {
      const res = await fetch(UPLOAD_URL, { method: 'POST', body: form });
      resBody = await res.text();
      try { parsed = JSON.parse(resBody) as ChatHeadV1Response; } catch { /* keep as text */ }

      if (parsed?.status === 'success' && parsed?.data?.name) {
        status = 'uploaded';
        chatheadFilename = parsed.data.name as string;
      }
    } catch (err) {
      resBody = `fetch-error: ${(err as Error).message}`;
    }

    await db.query(
      `UPDATE data_files
         SET upload_status     = $2,
             upload_response   = $3,
             chathead_filename = $4,
             uploaded_at       = NOW()
       WHERE id = $1`,
      [id, status, resBody, chatheadFilename]
    );
    return { ok: status === 'uploaded', response: resBody, parsed, chatheadFilename };
  }

  // ── Step 3: create broadcast ───────────────────────────────────────────

  /**
   * @param {object} opts
   * @param {number} opts.dataFileId          row id from data_files
   * @param {string} opts.dataFilename         the .data filename to reference
   * @param {number} opts.channelId
   * @param {string} [opts.channelName]
   * @param {number} opts.templateId
   * @param {string} [opts.templateName]
   * @param {string} opts.name                 display name in ChatHead UI
   * @param {Date|string} opts.sendTime        Date or 'YYYY-MM-DD HH:MM:SS'
   *
   * Note: ChatHead's v1 docs show `subject` as required but ChatHead support
   * confirmed (2026-06-02) that we should NOT send it — they ignore it / it
   * may cause issues. We drop it entirely from the query string.
   */
  static async createBroadcast(opts: CreateBroadcastArgs): Promise<CreateBroadcastResult> {
    const {
      dataFileId, dataFilename, channelId, channelName,
      templateId, templateName, name, sendTime,
    } = opts;

    const sendTimeStr = sendTime instanceof Date
      ? formatChatHeadDate(sendTime)
      : String(sendTime);

    const params = new URLSearchParams({
      c:           CLIENT,
      name:        name,
      channel:     String(channelId),
      // dataFilename here MUST be the value ChatHead returned in the upload
      // response (`data.name`, e.g. `1780487805ak_test.data`) — NOT the
      // user-friendly filename. Callers must pass the right one.
      data_file:   dataFilename,
      template_id: String(templateId),
      send_time:   sendTimeStr,
    });

    const url = `${BASE}/broadcast/add/?${params.toString()}`;
    let responseBody: string | ChatHeadV1Response | null = null;
    let status = 'queued';
    let chatheadBroadcastId: string | number | null = null;

    try {
      const res = await fetch(url);
      responseBody = await res.text().catch(() => '');
      try { responseBody = JSON.parse(responseBody) as ChatHeadV1Response; } catch { /* keep as text */ }

      const msg = (responseBody && (responseBody as ChatHeadV1Response).msg) || '';
      if (/Broadcast Added/i.test(msg)) {
        status = 'succeeded';
        chatheadBroadcastId = (responseBody as ChatHeadV1Response | null)?.data?.broadcast_id ?? null;
      } else if (/Valid data/i.test(msg)) {
        status = 'submitted';   // ambiguous response — params validated but not confirmed
      } else if ((responseBody && (responseBody as ChatHeadV1Response).status) === 'success') {
        status = 'submitted';
      } else {
        status = 'failed';
      }
    } catch (err) {
      responseBody = { error: (err as Error).message };
      status = 'failed';
    }

    const { rows: [row] } = await db.query<{ id: number; status: string; chathead_broadcast_id: string | number | null }>(
      `INSERT INTO chathead_broadcasts (
         data_file_id, api_version, name, channel_id, channel_name,
         template_id, template_name, send_time,
         request_payload, response_payload, chathead_broadcast_id, status
       ) VALUES ($1, 'v1', $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11)
       RETURNING id, status, chathead_broadcast_id`,
      [
        dataFileId, name, channelId, channelName || null,
        templateId, templateName || null, sendTimeStr,
        JSON.stringify({ url, params: Object.fromEntries(params) }),
        JSON.stringify(responseBody),
        chatheadBroadcastId,
        status,
      ]
    );
    return { id: row.id, status: row.status, chatheadBroadcastId: row.chathead_broadcast_id, raw: responseBody };
  }

  // ── One-shot convenience: build → upload → broadcast ───────────────────

  static async sendBroadcast({
    contacts, filename, channelId, channelName, templateId, templateName,
    name, sendTime, defaultMedia, headerMedia, cardMedia, carousel,
  }: SendBroadcastArgs): Promise<SendBroadcastResult> {
    // Carousel spec, when the caller has one: every row then gets c{i}_media (+ c{i}_{j}_url)
    // instead of a header image. Without it the template is sent exactly as before.
    const cards = toCarouselSpec(carousel, cardMedia);
    // The node's own header image replaces every row's, so no template lookup is needed.
    const nodeMedia = !cards && isHttpUrl(headerMedia) ? String(headerMedia).trim() : null;

    // Resolve the template's own header image once per send, so any contact whose
    // row has no `img` still goes out with the artwork the template was approved
    // with. An explicit `defaultMedia` from the caller wins over the lookup.
    const templateMedia = cards || nodeMedia ? null : !blank(defaultMedia)
      ? defaultMedia
      : await this.fetchTemplateMedia(templateId);

    const dataFile = await this.buildAndSaveDataFile(contacts, {
      filename, defaultMedia: templateMedia, headerMedia: nodeMedia, carousel: cards,
    });
    const upload   = await this.uploadDataFile(dataFile);
    if (!upload.ok || !upload.chatheadFilename) {
      return { success: false, stage: 'upload', error: upload.response, dataFileId: dataFile.id };
    }
    const broadcast = await this.createBroadcast({
      dataFileId:   dataFile.id,
      dataFilename: upload.chatheadFilename,        // ← timestamp-prefixed name from ChatHead
      channelId, channelName, templateId, templateName,
      name, sendTime,
    });
    return { success: broadcast.status !== 'failed', broadcast, dataFileId: dataFile.id };
  }
}

/**
 * `send_time` for broadcast/add — "YYYY-MM-DD HH:MM:SS", no timezone marker.
 *
 * This USED TO read the host clock (getFullYear/getHours/…), so the string meant whatever
 * timezone the machine happened to be set to. Production runs UTC so it was right by accident;
 * the same code on a TZ=Asia/Dubai host sends a time four hours ahead for a broadcast meant to
 * go out now, and a local run produced exactly that (broadcast 2947: "17:30:19" for 13:30 UTC).
 *
 * Now pinned to CHATHEAD_SEND_TZ (default UTC), so the output no longer depends on the host.
 * On the production server this emits the identical string it emitted before — the fix removes
 * the host dependency without changing today's behaviour.
 *
 * ChatHead does not document the timezone of this field, and a broadcast carrying a timestamp
 * four hours in the future still sent immediately — so they may not honour it as a schedule at
 * all. If they confirm a timezone, set CHATHEAD_SEND_TZ to it rather than editing this.
 */
const CHATHEAD_SEND_TZ = process.env.CHATHEAD_SEND_TZ || 'UTC';

function formatChatHeadDate(d: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CHATHEAD_SEND_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(d).reduce<Record<string, string>>((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  // en-CA gives ISO-ordered numeric parts; hour can come back as "24" at midnight.
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}:${parts.second}`;
}

export default ChatHeadV1Service;
