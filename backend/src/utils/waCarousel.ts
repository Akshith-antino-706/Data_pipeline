// WhatsApp carousel templates — validation + payload shape for ChatHead's account/templates/add.
// A carousel is a top-level body above 2–10 cards; each card has its own image/video header,
// optional body (≤160 chars) and up to 2 buttons. Rules mirror ChatHead's own checks so the
// user sees the problem before the request goes out:
//   • category must be marketing
//   • no top-level header_text / footer_text / media_file / buttons — those live on the cards
//   • every card uses the same header_format, and the same button kinds in the same order
//   • card buttons: quick_reply, call_to_action (url|phone) or url_dynamic — no OTP / copy code

import type {
  ChatheadCarouselCardPayload, ChatheadTemplateBody, ChatheadTemplateButton,
} from '../types/routesChathead.js';
import type {
  CarouselSpec, WaCardOverride, WaTemplateCard, WaTemplateCardButton, WaTemplateDetails,
} from '../types/servicesChatHead.js';

export const CARD_HEADER_FORMATS: (string | undefined)[] = ['image', 'video'];
export const CARD_BTN_TYPES: (string | undefined)[]      = ['quick_reply', 'call_to_action', 'url_dynamic'];
export const CARD_BODY_MAX       = 160;

export type CarouselResult = { error: string } | { error?: undefined; cards: ChatheadCarouselCardPayload[] };

const clean = (s: string | undefined): string | undefined => (typeof s === 'string' ? s.trim() : s);

/** Kind used for the "same buttons on every card" rule — static and dynamic URLs are both URL. */
function buttonKind(btn: ChatheadTemplateButton): string {
  if (btn.type === 'quick_reply') return 'quick_reply';
  return btn.sub_type === 'phone' ? 'phone' : 'url';
}

/** Error message for one card button, or null when it is valid. */
function buttonError(btn: ChatheadTemplateButton, n: number): string | null {
  if (!CARD_BTN_TYPES.includes(btn.type)) return `Card ${n} only supports quick reply, URL and phone buttons!`;
  if (btn.type === 'quick_reply') return btn.value ? null : `Card ${n} quick_reply button needs a value (label)`;
  if (!['url', 'phone'].includes(btn.sub_type ?? '')) return `Card ${n} button.sub_type must be url or phone (got ${btn.sub_type})`;
  if (!btn.value || !btn.text) return `Card ${n} ${btn.type} button needs value + text`;
  if (btn.type === 'url_dynamic') {
    if (btn.sub_type !== 'url') return `Card ${n} url_dynamic button must be a url`;
    if (!/\{\{\s*1\s*\}\}/.test(btn.value)) return `Card ${n} url_dynamic value must contain the {{1}} placeholder`;
    if (!btn.example) return `Card ${n} url_dynamic button needs a non-empty example value for {{1}}`;
  }
  return null;
}

/**
 * Validate a carousel request body and build its `cards` array.
 * @param b    request body (formate === 'carousel')
 * @param tidy text cleaner applied to card body + button text (emoji strip)
 */
export function buildCarouselCards(b: ChatheadTemplateBody, tidy: (s: string) => string = (s) => s): CarouselResult {
  if (b.category !== 'marketing') return { error: 'Carousel templates must use the marketing category!' };
  for (const k of ['header_text', 'footer_text', 'media_file'] as const) {
    if (b[k]) return { error: `'${k}' is not allowed on carousel templates, use cards instead!` };
  }
  if (Array.isArray(b.buttons) && b.buttons.length) return { error: 'Top-level buttons are not allowed on carousel templates, put buttons on the cards!' };

  const cards = Array.isArray(b.cards) ? b.cards : [];
  if (cards.length < 2 || cards.length > 10) return { error: 'Carousel templates need between 2 and 10 cards!' };

  const out: ChatheadCarouselCardPayload[] = [];
  let firstFormat: string | null = null, firstKinds: string | null = null;
  for (let i = 0; i < cards.length; i++) {
    const c = cards[i] || {}, n = i + 1;
    if (!CARD_HEADER_FORMATS.includes(c.header_format)) return { error: `Card ${n} header_format must be image or video!` };
    const headerFormat = c.header_format as string;
    if (firstFormat == null) firstFormat = headerFormat;
    else if (headerFormat !== firstFormat) return { error: 'All cards must use the same header_format!' };
    const mediaFile = clean(c.media_file);
    if (!mediaFile) return { error: `Card ${n} media_file is missing!` };

    const body = c.body ? tidy(String(c.body)) : '';
    if (body.length > CARD_BODY_MAX) return { error: `Card ${n} body must be ${CARD_BODY_MAX} characters or less!` };

    const buttons: ChatheadTemplateButton[] = (Array.isArray(c.buttons) ? c.buttons : []).map(btn => ({
      ...btn, value: clean(btn.value), text: clean(btn.text), example: clean(btn.example),
    }));
    if (buttons.length > 2) return { error: `Card ${n} can have at most 2 buttons!` };
    for (const btn of buttons) {
      const e = buttonError(btn, n);
      if (e) return { error: e };
    }
    const kinds = buttons.map(buttonKind).join(',');
    if (firstKinds == null) firstKinds = kinds;
    else if (kinds !== firstKinds) return { error: 'All cards must have the same button types in the same order!' };

    const card: ChatheadCarouselCardPayload = { header_format: headerFormat, media_file: mediaFile };
    if (body) card.body = body;
    if (c.body_examples && typeof c.body_examples === 'object') card.body_examples = c.body_examples;
    if (buttons.length) card.buttons = buttons.map(bt => ({ ...bt, ...(bt.text ? { text: tidy(bt.text) } : {}) }));
    out.push(card);
  }
  return { cards: out };
}

// ── Journey sends: templates/get → .data spec ─────────────────────────────────────────────
// A journey WhatsApp node only stores the template id (plus optional per-card overrides).
// At send time the template itself is read from ChatHead's templates/get, so the .data shape
// always follows what ChatHead says the template is — never a value saved on the node.

const str = (v: unknown): string => (v == null ? '' : String(v).trim());

/** A public http(s) link. A Meta upload handle ("4:cGhw…:e:…") is not one. */
export const isHttpUrl = (v: unknown): boolean => /^https?:\/\/\S+$/i.test(str(v));

/**
 * A url_dynamic button's value already starts with the site (e.g. https://www.raynatours.com/{{1}}),
 * so the row carries the path only — same rule as `0_url` on standard templates.
 */
export const relativeUrl = (v: unknown): string => str(v).replace(/^https?:\/\/[^/]+\/?/i, '');

/** ChatHead `vars` entries come back as plain names or as { name } objects. */
function varName(v: unknown): string {
  if (v && typeof v === 'object') return str((v as { name?: unknown }).name);
  return str(v);
}

/** Normalise the `data` object of account/templates/get. */
/** One button as templates/get returns it (top level or on a card). */
function normalizeButton(b: Record<string, unknown>, j: number): WaTemplateCardButton {
  return {
    index:   j,
    type:    str(b.type),
    subType: str(b.sub_type),
    text:    str(b.text || b.title),
    value:   str(b.value),
    dynamic: str(b.type) === 'url_dynamic',
  };
}

export function normalizeTemplateDetails(data: Record<string, unknown>): WaTemplateDetails {
  const cards = (Array.isArray(data.cards) ? data.cards : []) as Record<string, unknown>[];
  const topButtons = (Array.isArray(data.button) ? data.button : []) as Record<string, unknown>[];
  return {
    id:         Number(data.id),
    name:       str(data.template_code || data.name),
    channel:    data.channel == null ? null : Number(data.channel),
    formate:    str(data.formate).toLowerCase(),
    metaStatus: data.meta_status == null ? null : str(data.meta_status),
    vars:       (Array.isArray(data.vars) ? data.vars : []).map(varName).filter(Boolean),
    buttons:    topButtons.map(normalizeButton),
    cards: cards.map((c, i): WaTemplateCard => {
      const media = str(c.media_link) || null;
      const buttons = (Array.isArray(c.button) ? c.button : []) as Record<string, unknown>[];
      return {
        index:       i,
        headerFormat: str(c.header_format) || 'image',
        media,
        mediaIsUrl:  isHttpUrl(media),
        body:        str(c.body),
        buttons: buttons.map(normalizeButton),
      };
    }),
  };
}

export type CarouselResolveError = { reason: 'carousel_media_missing' | 'carousel_url_missing'; card: number; button?: number };

/**
 * Card image + dynamic button URLs for every card.
 *   image: node override (http link) → the template's media_link (when it is a link)
 *   url:   node override for each url_dynamic button (stored as a path)
 * A card with no usable image, or a dynamic button with no suffix, is an error: WhatsApp would
 * reject the whole broadcast, so the caller blocks instead of sending.
 */
export function resolveCarousel(
  details: WaTemplateDetails,
  overrides: (WaCardOverride | null | undefined)[] | null | undefined,
): { spec: CarouselSpec; error?: undefined } | { error: CarouselResolveError } {
  const ov = Array.isArray(overrides) ? overrides : [];
  const cards: CarouselSpec['cards'] = [];
  for (const card of details.cards) {
    const o = ov[card.index] || {};
    const media = isHttpUrl(o.media) ? str(o.media) : (card.mediaIsUrl ? str(card.media) : '');
    if (!media) return { error: { reason: 'carousel_media_missing', card: card.index } };
    const urls: (string | null)[] = [];
    for (const b of card.buttons) {
      if (!b.dynamic) { urls.push(null); continue; }
      const suffix = relativeUrl(o.urls?.[String(b.index)]);
      if (!suffix) return { error: { reason: 'carousel_url_missing', card: card.index, button: b.index } };
      urls.push(suffix);
    }
    cards.push({ media, urls });
  }
  return { spec: { cards, vars: details.vars } };
}
