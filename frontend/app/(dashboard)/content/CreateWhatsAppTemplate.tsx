'use client';

/**
 * Create WhatsApp Template — submits a NEW WhatsApp template to ChatHead → Meta review,
 * via POST /api/v3/chathead/templates/create. Handles every category / format / button
 * type + enum from the ChatHead Templates API:
 *   category : utility | marketing | authentication
 *   formate  : text | media_image | media_document | media_video   (non-auth)
 *   buttons  : quick_reply(text) · call_to_action(url|phone) · url_dynamic(url + {{1}}) · OTP(COPY_CODE)
 *   auth-only: add_security_recommendation, code_expiration_minutes
 *   carousel : marketing only — body on top, 2–10 cards (same image|video header, ≤160-char body,
 *              ≤2 buttons with the same layout on every card); no top-level footer/media/buttons
 *
 * Layout: numbered form sections on the left, a live WhatsApp phone preview on the right, and a
 * sticky submit bar that lists exactly what is still missing.
 */
import { useState, useEffect, useMemo, type ReactNode } from 'react';
import {
  MessageSquarePlus, Plus, Trash2, Loader2, CheckCircle2, XCircle, Receipt, Megaphone, KeyRound,
  Type, Image as ImageIcon, FileText, Video, GalleryHorizontalEnd, ExternalLink, Phone, Reply, Copy,
  CheckCheck, CircleAlert, ShieldCheck, RefreshCw, type LucideIcon,
} from 'lucide-react';
import { getWhatsAppChannels, createWhatsAppTemplate, getWhatsAppTemplateStatus } from '@/lib/api';
import { Button, Field, Input, Select } from '@/components/ui';
import { WaImageUpload } from '../journeys/WaImageUpload';
import s from './CreateWhatsAppTemplate.module.css';

interface WaChannel { id: string | number; name?: string }
interface TemplateButton { type: string; sub_type: string; value: string; text: string; example: string }
interface TemplateForm {
  channel: string; name: string; category: string; formate: string;
  body: string; footer_text: string; media_file: string;
  add_security_recommendation: boolean; code_expiration_minutes: number | string;
}
interface TemplateData { template_id?: string | number; meta_id?: string; meta_status?: string }
interface WaApiResponse { success?: boolean; data?: TemplateData; msg?: string; error?: string }
/** Button kind shared by every carousel card (Meta requires the same layout on all cards). */
interface CardButtonLayout { type: 'quick_reply' | 'call_to_action' | 'url_dynamic'; sub_type: string }
/** What the user typed for one card button (fields depend on the layout's type). */
interface CardButtonValues { value?: string; text?: string; example?: string }
/** One carousel card in the form. */
interface CarouselCardForm { media_file: string; body: string; examples: Record<string, string>; buttons: CardButtonValues[] }
/** One carousel card / card button as sent to the API. */
interface CarouselCardButtonPayload { type: string; sub_type: string; value: string; text?: string; example?: string }
interface CarouselCardPayload { header_format: string; media_file: string; body?: string; body_examples?: Record<string, string>; buttons?: CarouselCardButtonPayload[] }
interface SubmitResult {
  ok?: boolean; data?: TemplateData; msg?: string; error?: string;
  statusData?: TemplateData; statusError?: string;
}

const CATEGORIES: { value: string; label: string; hint: string; icon: LucideIcon }[] = [
  { value: 'utility',        label: 'Utility',        hint: 'Booking confirmations, updates, reminders', icon: Receipt },
  { value: 'marketing',      label: 'Marketing',      hint: 'Offers, promotions, announcements',         icon: Megaphone },
  { value: 'authentication', label: 'Authentication', hint: 'One-time passcodes and verification',       icon: KeyRound },
];
const FORMATS: { value: string; label: string; icon: LucideIcon }[] = [
  { value: 'text',           label: 'Text',     icon: Type },
  { value: 'media_image',    label: 'Image',    icon: ImageIcon },
  { value: 'media_video',    label: 'Video',    icon: Video },
  { value: 'media_document', label: 'Document', icon: FileText },
  { value: 'carousel',       label: 'Carousel', icon: GalleryHorizontalEnd },
];
const BLANK_BTN = { type: 'quick_reply', sub_type: 'text', value: '', text: '', example: '' };
const CARD_MIN = 2, CARD_MAX = 10, CARD_BODY_MAX = 160, CARD_BTN_MAX = 2;
const BODY_MAX = 1024, FOOTER_MAX = 60, BTN_TEXT_MAX = 25, BTN_MAX = 10;
const blankCard = (): CarouselCardForm => ({ media_file: '', body: '', examples: {}, buttons: [] });

/** Unique {{named}} placeholders in a text, in order of first use. */
const findPlaceholders = (text: string): string[] =>
  [...new Set([...String(text).matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map(m => m[1]))];

const isHttp = (v: string) => /^https?:\/\/\S+$/i.test(v.trim());
const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

/** Body text for the preview: {{var}} → its example (highlighted), or the raw tag. */
function PreviewText({ text, examples, empty }: { text: string; examples: Record<string, string>; empty: string }) {
  if (!text.trim()) return <span className={s.placeholderText}>{empty}</span>;
  const parts = text.split(/(\{\{\s*[a-zA-Z0-9_]+\s*\}\})/g);
  return <>{parts.map((p, i) => {
    const m = p.match(/^\{\{\s*([a-zA-Z0-9_]+)\s*\}\}$/);
    if (!m) return <span key={i}>{p}</span>;
    return <span key={i} className={s.ph}>{examples[m[1]]?.trim() || p}</span>;
  })}</>;
}

function PreviewMedia({ kind, url }: { kind: string; url: string }) {
  if (kind === 'document') {
    return <div className={cx(s.media, s.mediaDoc)}><FileText size={26} aria-hidden="true" /><span>{url ? url.split('/').pop() : 'document.pdf'}</span></div>;
  }
  return (
    <div className={s.media}>
      {kind === 'image' && isHttp(url)
        ? <img src={url} alt="" />
        : kind === 'video' ? <Video size={30} aria-hidden="true" /> : <ImageIcon size={30} aria-hidden="true" />}
    </div>
  );
}

function PreviewButton({ kind, label }: { kind: string; label: string }) {
  const Icon = kind === 'phone' ? Phone : kind === 'quick_reply' ? Reply : kind === 'otp' ? Copy : ExternalLink;
  return <div className={s.btn}><Icon size={14} aria-hidden="true" />{label}</div>;
}

function Section({ n, title, hint, done, children }: { n: number; title: string; hint?: ReactNode; done?: boolean; children: ReactNode }) {
  return (
    <section className={s.section} aria-label={title}>
      <div className={s.secHead}>
        <span className={cx(s.num, done && s.done)} aria-hidden="true">{done ? <CheckCheck size={13} /> : n}</span>
        <h4 className={s.secTitle}>{title}</h4>
        {hint && <span className={s.secHint}>{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function Counter({ n, max }: { n: number; max: number }) {
  return <span className={cx(s.count, n > max && s.over)}>{n}/{max}</span>;
}

export default function CreateWhatsAppTemplate() {
  const [channels, setChannels] = useState<WaChannel[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [f, setF] = useState<TemplateForm>({
    channel: '', name: '', category: 'marketing', formate: 'text',
    body: '', footer_text: '', media_file: '',
    add_security_recommendation: true, code_expiration_minutes: 10,
  });
  const [examples, setExamples] = useState<Record<string, string>>({});
  const [buttons, setButtons] = useState<TemplateButton[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<SubmitResult | null>(null);
  // Carousel: one header format + one button layout shared by every card (Meta requires both to match).
  const [cardFormat, setCardFormat] = useState<'image' | 'video'>('image');
  const [cardBtnLayout, setCardBtnLayout] = useState<CardButtonLayout[]>([]);
  const [cards, setCards] = useState<CarouselCardForm[]>([blankCard(), blankCard()]);
  const set = (k: keyof TemplateForm, v: TemplateForm[keyof TemplateForm]) => setF(p => ({ ...p, [k]: v }));

  useEffect(() => { getWhatsAppChannels().then(r => setChannels((r as { data?: WaChannel[] }).data || [])).catch((e: Error) => setErr(e.message)); }, []);

  const isAuth = f.category === 'authentication';
  const isCarousel = !isAuth && f.formate === 'carousel';
  const isMedia = !isAuth && !isCarousel && f.formate !== 'text';
  const mediaKind = f.formate.replace('media_', '');

  const placeholders = useMemo(() => findPlaceholders(f.body), [f.body]);

  // Carousels are marketing-only: picking carousel switches the category, and leaving marketing
  // drops the carousel format.
  const setCategory = (category: string) => setF(p => ({ ...p, category, ...(category !== 'marketing' && p.formate === 'carousel' ? { formate: 'text' } : {}) }));
  const setFormat = (formate: string) => setF(p => ({ ...p, formate, ...(formate === 'carousel' ? { category: 'marketing' } : {}) }));

  const addButton = () => setButtons(b => b.length < BTN_MAX ? [...b, { ...BLANK_BTN }] : b);
  const updateButton = (i: number, patch: Partial<TemplateButton>) => setButtons(b => b.map((x, j) => j === i ? { ...x, ...patch } : x));
  const removeButton = (i: number) => setButtons(b => b.filter((_, j) => j !== i));

  const updateCard = (i: number, patch: Partial<CarouselCardForm>) => setCards(cs => cs.map((c, j) => j === i ? { ...c, ...patch } : c));
  const updateCardButton = (i: number, k: number, patch: CardButtonValues) => setCards(cs => cs.map((c, j) => {
    if (j !== i) return c;
    const btns = [...c.buttons];
    btns[k] = { ...(btns[k] || {}), ...patch };
    return { ...c, buttons: btns };
  }));
  const addCard = () => setCards(cs => cs.length < CARD_MAX ? [...cs, blankCard()] : cs);
  const removeCard = (i: number) => setCards(cs => cs.length > CARD_MIN ? cs.filter((_, j) => j !== i) : cs);
  const addCardBtn = () => setCardBtnLayout(l => l.length < CARD_BTN_MAX ? [...l, { type: 'call_to_action', sub_type: 'url' }] : l);
  const setCardBtnType = (k: number, value: string) => {
    // value is quick_reply | url | phone | url_dynamic — stored as the API's type + sub_type
    const L: CardButtonLayout = value === 'quick_reply' ? { type: 'quick_reply', sub_type: 'text' }
      : value === 'url_dynamic' ? { type: 'url_dynamic', sub_type: 'url' }
      : { type: 'call_to_action', sub_type: value };
    setCardBtnLayout(l => l.map((x, j) => j === k ? L : x));
    setCards(cs => cs.map(c => ({ ...c, buttons: c.buttons.map((b, j) => j === k ? {} : b) })));
  };
  const removeCardBtn = (k: number) => {
    setCardBtnLayout(l => l.filter((_, j) => j !== k));
    setCards(cs => cs.map(c => ({ ...c, buttons: c.buttons.filter((_, j) => j !== k) })));
  };

  const cardButtonPayload = (L: CardButtonLayout, v: CardButtonValues = {}): CarouselCardButtonPayload => {
    if (L.type === 'quick_reply') return { type: 'quick_reply', sub_type: 'text', value: v.value || '' };
    if (L.type === 'url_dynamic') return { type: 'url_dynamic', sub_type: 'url', value: v.value || '', text: v.text || '', example: v.example || '' };
    return { type: 'call_to_action', sub_type: L.sub_type, value: v.value || '', text: v.text || '' };
  };
  const cardButtonFilled = (L: CardButtonLayout, v: CardButtonValues = {}): boolean => {
    if (L.type === 'quick_reply') return !!v.value?.trim();
    if (!v.text?.trim() || !v.value?.trim()) return false;
    return L.type !== 'url_dynamic' || (/\{\{\s*1\s*\}\}/.test(v.value ?? '') && !!v.example?.trim());
  };
  const cardsValid = cards.length >= CARD_MIN && cards.length <= CARD_MAX && cards.every(c =>
    c.media_file.trim() && c.body.length <= CARD_BODY_MAX && cardBtnLayout.every((L, k) => cardButtonFilled(L, c.buttons[k])));

  const submit = async () => {
    setResult(null); setSubmitting(true);
    try {
      const payload: Record<string, unknown> = { channel: f.channel, name: f.name.trim(), category: f.category };
      if (isAuth) {
        payload.add_security_recommendation = !!f.add_security_recommendation;
        payload.code_expiration_minutes = Number(f.code_expiration_minutes) || 10;
        payload.buttons = [{ type: 'OTP', otp_type: 'COPY_CODE' }];
      } else {
        payload.formate = f.formate;
        payload.body = f.body;
        if (placeholders.length) payload.body_examples = Object.fromEntries(placeholders.map(p => [p, examples[p] || '']));
        if (isCarousel) {
          payload.cards = cards.map(c => {
            const card: CarouselCardPayload = { header_format: cardFormat, media_file: c.media_file.trim() };
            if (c.body.trim()) {
              card.body = c.body;
              const phs = findPlaceholders(c.body);
              if (phs.length) card.body_examples = Object.fromEntries(phs.map(p => [p, c.examples[p] || '']));
            }
            if (cardBtnLayout.length) card.buttons = cardBtnLayout.map((L, k) => cardButtonPayload(L, c.buttons[k]));
            return card;
          });
        }
        if (!isCarousel && f.footer_text.trim()) payload.footer_text = f.footer_text.trim();
        if (isMedia) payload.media_file = f.media_file.trim();
        if (!isCarousel && buttons.length) {
          payload.buttons = buttons.map(b => {
            if (b.type === 'quick_reply') return { type: 'quick_reply', sub_type: 'text', value: b.value };
            if (b.type === 'url_dynamic') return { type: 'url_dynamic', sub_type: 'url', value: b.value, text: b.text, example: b.example };
            return { type: 'call_to_action', sub_type: b.sub_type, value: b.value, text: b.text };
          });
        }
      }
      const r = await createWhatsAppTemplate(payload) as WaApiResponse;
      setResult({ ok: !!r.success, data: r.data, msg: r.msg, error: r.error });
    } catch (e) {
      setResult({ ok: false, error: (e as Error).message });
    } finally { setSubmitting(false); }
  };

  const checkStatus = async () => {
    if (!result?.data?.template_id) return;
    const r = await getWhatsAppTemplateStatus(result.data.template_id).catch((e: Error) => ({ error: e.message })) as WaApiResponse;
    setResult(p => ({ ...p, statusData: r.data, statusError: r.error }));
  };

  const nameValid = /^[a-z0-9_]+$/.test(f.name);
  const canSubmit = f.channel && nameValid && !submitting &&
    (isAuth || (f.body.trim() && (!isMedia || f.media_file.trim()) && (!isCarousel || cardsValid)));

  // What still blocks submitting — shown in the footer instead of a silently disabled button.
  const missing: string[] = [];
  if (!f.channel) missing.push('Channel');
  if (!nameValid) missing.push('Template name');
  if (!isAuth) {
    if (!f.body.trim()) missing.push('Message body');
    if (isMedia && !f.media_file.trim()) missing.push(`${mediaKind[0].toUpperCase()}${mediaKind.slice(1)} link`);
    if (isCarousel) {
      cards.forEach((c, i) => {
        if (!c.media_file.trim()) missing.push(`Card ${i + 1} ${cardFormat}`);
        else if (c.body.length > CARD_BODY_MAX) missing.push(`Card ${i + 1} text too long`);
        else if (!cardBtnLayout.every((L, k) => cardButtonFilled(L, c.buttons[k]))) missing.push(`Card ${i + 1} buttons`);
      });
    }
  }
  const basicsDone = !!f.channel && nameValid;
  const contentDone = isAuth || (!!f.body.trim() && (!isMedia || !!f.media_file.trim()));
  const channelName = channels.find(c => String(c.id) === f.channel)?.name;

  const btnPreviewLabel = (b: TemplateButton) => (b.type === 'quick_reply' ? b.value : b.text) || 'Button';
  const btnPreviewKind = (b: TemplateButton) => b.type === 'quick_reply' ? 'quick_reply' : b.sub_type === 'phone' ? 'phone' : 'url';

  return (
    <div className={s.root}>
      <div className={s.head}>
        <div className={s.badge}><MessageSquarePlus size={20} aria-hidden="true" /></div>
        <div className={s.headText}>
          <h3 className={s.title}>Create WhatsApp template</h3>
          <p className={s.sub}>Build the message, check the preview, then submit it to Meta for review through ChatHead.</p>
        </div>
        <div className={s.flow} aria-hidden="true">
          <span className={cx(s.flowStep, s.on)}>Build</span>›<span className={cx(s.flowStep, result?.ok && s.on)}>Meta review</span>›<span className={s.flowStep}>Use in journey</span>
        </div>
      </div>

      <div className={s.body}>
        <div className={s.form}>
          {err && <div className="ui-err" role="alert">Couldn’t load WhatsApp channels: {err}</div>}

          {/* 1 — Basics */}
          <Section n={1} title="Basics" done={basicsDone}>
            <div className={s.row2}>
              <Field label="Channel" required>
                {p => (
                  <Select {...p} value={f.channel} onChange={e => set('channel', e.target.value)}>
                    <option value="">Select a channel…</option>
                    {channels.map(c => <option key={c.id} value={c.id}>{c.name} (#{c.id})</option>)}
                  </Select>
                )}
              </Field>
              <Field label="Template name" required
                help={<span className={s.nameHint}>Lowercase letters, numbers and <code>_</code> only. Can’t be changed later.</span>}
                error={f.name && !nameValid ? 'Use lowercase letters, numbers and underscores only.' : undefined}>
                {p => <Input {...p} value={f.name} placeholder="rayna_booking_confirmation"
                  onChange={e => set('name', e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))} />}
              </Field>
            </div>
          </Section>

          {/* 2 — Category */}
          <Section n={2} title="Category" hint="Meta prices and reviews each category differently" done>
            <div className={s.tiles} role="radiogroup" aria-label="Category">
              {CATEGORIES.map(c => {
                const Icon = c.icon;
                return (
                  <button key={c.value} type="button" role="radio" aria-checked={f.category === c.value} className={s.tile} onClick={() => setCategory(c.value)}>
                    <span className={s.tileIcon}><Icon size={16} aria-hidden="true" /></span>
                    <span className={s.tileName}>{c.label}</span>
                    <span className={s.tileHint}>{c.hint}</span>
                  </button>
                );
              })}
            </div>
          </Section>

          {isAuth ? (
            <Section n={3} title="Code settings" done>
              <div className={s.row2}>
                <Field label="Code expires after (minutes)" help="Between 1 and 90.">
                  {p => <Input {...p} type="number" min={1} max={90} value={f.code_expiration_minutes} onChange={e => set('code_expiration_minutes', e.target.value)} />}
                </Field>
                <label className={s.toggleRow} style={{ alignSelf: 'center' }}>
                  <input type="checkbox" checked={f.add_security_recommendation} onChange={e => set('add_security_recommendation', e.target.checked)} />
                  Add “Do not share this code” note
                </label>
              </div>
              <div className={s.infoBox}>
                <ShieldCheck size={16} aria-hidden="true" style={{ flex: 'none', marginTop: 1 }} />
                Authentication templates use Meta’s fixed wording and always include a <strong>&nbsp;Copy code&nbsp;</strong> button — no body or media needed.
              </div>
            </Section>
          ) : (
            <>
              {/* 3 — Format & content */}
              <Section n={3} title="Format & content" done={contentDone}>
                <div className={cx(s.tiles, s.tilesSm)} role="radiogroup" aria-label="Format">
                  {FORMATS.map(o => {
                    const Icon = o.icon;
                    return (
                      <button key={o.value} type="button" role="radio" aria-checked={f.formate === o.value} className={cx(s.tile, s.tileSm)} onClick={() => setFormat(o.value)}
                        title={o.value === 'carousel' ? '2–10 swipeable cards (Marketing only)' : undefined}>
                        <span className={s.tileIcon}><Icon size={14} aria-hidden="true" /></span>
                        <span className={s.tileName}>{o.label}</span>
                      </button>
                    );
                  })}
                </div>

                {isMedia && (
                  <Field label={`Header ${mediaKind}`} required
                    help={f.formate === 'media_image' ? 'A sample image for Meta’s review — paste a link or upload a JPEG/PNG.' : `A public link to a sample ${mediaKind} for Meta’s review.`}>
                    {p => (
                      <div className={s.inputWithAction}>
                        <Input {...p} value={f.media_file} onChange={e => set('media_file', e.target.value)} placeholder={`https://…/example.${f.formate === 'media_video' ? 'mp4' : f.formate === 'media_document' ? 'pdf' : 'jpg'}`} />
                        {/* Upload is for images only (JPEG/PNG); video and document headers stay as links. */}
                        {f.formate === 'media_image' && <WaImageUpload onUploaded={url => set('media_file', url)} />}
                      </div>
                    )}
                  </Field>
                )}

                <Field label={<span className={s.labelRow}>{isCarousel ? 'Message above the cards' : 'Message body'}<Counter n={f.body.length} max={BODY_MAX} /></span>} required
                  help={<>Add variables as <code>{'{{customer_name}}'}</code>. Each one needs an example value for Meta.</>}>
                  {p => <textarea {...p} className={cx('ui-input', s.textarea)} value={f.body} rows={5} onChange={e => set('body', e.target.value)}
                    placeholder="Hi {{customer_name}}, your booking {{booking_id}} is confirmed…" />}
                </Field>

                {placeholders.length > 0 && (
                  <div className={s.vars}>
                    <span className={s.varsHead}>Example values ({placeholders.length}) — shown to Meta and in the preview</span>
                    {placeholders.map(ph => (
                      <div key={ph} className={s.varRow}>
                        <span className={s.varChip} title={`{{${ph}}}`}>{`{{${ph}}}`}</span>
                        <Input aria-label={`Example for ${ph}`} value={examples[ph] || ''} onChange={e => setExamples(x => ({ ...x, [ph]: e.target.value }))} placeholder={`e.g. value for ${ph}`} />
                      </div>
                    ))}
                  </div>
                )}

                {!isCarousel && (
                  <Field label={<span className={s.labelRow}>Footer (optional)<Counter n={f.footer_text.length} max={FOOTER_MAX} /></span>}>
                    {p => <Input {...p} value={f.footer_text} onChange={e => set('footer_text', e.target.value)} placeholder="Rayna Tours · raynatours.com" />}
                  </Field>
                )}
              </Section>

              {isCarousel ? (
                /* 4 — Cards */
                <Section n={4} title="Cards" hint={`${cards.length} of ${CARD_MAX} · every card shares the same header type and buttons`} done={cardsValid}>
                  <div className={s.row2}>
                    <Field label="Card header">
                      {p => (
                        <Select {...p} value={cardFormat} onChange={e => setCardFormat(e.target.value === 'video' ? 'video' : 'image')}>
                          <option value="image">Image</option>
                          <option value="video">Video</option>
                        </Select>
                      )}
                    </Field>
                  </div>

                  <div className={s.listHead}>
                    <span className={s.listTitle}>Card buttons ({cardBtnLayout.length}/{CARD_BTN_MAX})</span>
                    <Button size="sm" onClick={addCardBtn} disabled={cardBtnLayout.length >= CARD_BTN_MAX}><Plus size={13} aria-hidden="true" /> Add button</Button>
                  </div>
                  {cardBtnLayout.length === 0
                    ? <div className={s.empty}>No buttons — cards will show image and text only.</div>
                    : cardBtnLayout.map((L, k) => (
                      <div key={k} className={s.itemHead}>
                        <span className={s.itemTitle} style={{ minWidth: 64 }}>Button {k + 1}</span>
                        <Select aria-label={`Card button ${k + 1} type`} value={L.type === 'call_to_action' ? L.sub_type : L.type} onChange={e => setCardBtnType(k, e.target.value)} style={{ flex: 1 }}>
                          <option value="url">Website link</option>
                          <option value="url_dynamic">Website link with {'{{1}}'}</option>
                          <option value="phone">Call phone number</option>
                          <option value="quick_reply">Quick reply</option>
                        </Select>
                        <Button icon size="sm" variant="ghost" aria-label={`Remove button ${k + 1}`} onClick={() => removeCardBtn(k)}><Trash2 size={14} /></Button>
                      </div>
                    ))}
                  <span className={s.note}>Journeys can also send carousels one by one (single send), which supports link buttons only. A link with {'{{1}}'} needs its value on every card when sending.</span>

                  <div className={s.listHead}>
                    <span className={s.listTitle}>Cards</span>
                    <Button size="sm" onClick={addCard} disabled={cards.length >= CARD_MAX}><Plus size={13} aria-hidden="true" /> Add card</Button>
                  </div>
                  {cards.map((c, i) => {
                    const phs = findPlaceholders(c.body);
                    return (
                      <div key={i} className={s.item}>
                        <div className={s.itemHead}>
                          <span className={s.itemTitle}>Card {i + 1}</span>
                          <span style={{ flex: 1 }} />
                          <Button icon size="sm" variant="ghost" aria-label={`Remove card ${i + 1}`} onClick={() => removeCard(i)} disabled={cards.length <= CARD_MIN}
                            title={cards.length <= CARD_MIN ? `At least ${CARD_MIN} cards` : 'Remove card'}><Trash2 size={14} /></Button>
                        </div>
                        <div className={s.cardItem}>
                          <div className={s.thumb}>
                            {cardFormat === 'image' && isHttp(c.media_file) ? <img src={c.media_file} alt={`Card ${i + 1}`} /> : cardFormat === 'video' ? <Video size={22} aria-hidden="true" /> : <ImageIcon size={22} aria-hidden="true" />}
                          </div>
                          <div className={s.cardFields}>
                            <div className={s.inputWithAction}>
                              <Input aria-label={`Card ${i + 1} ${cardFormat} link`} value={c.media_file} onChange={e => updateCard(i, { media_file: e.target.value })}
                                placeholder={`${cardFormat === 'video' ? 'Video' : 'Image'} link — https://…/card-${i + 1}.${cardFormat === 'video' ? 'mp4' : 'jpg'}`} />
                              {cardFormat === 'image' && <WaImageUpload onUploaded={url => updateCard(i, { media_file: url })} />}
                            </div>
                            <div>
                              <textarea aria-label={`Card ${i + 1} text`} className={cx('ui-input', s.textarea)} style={{ minHeight: 60 }} rows={2} value={c.body}
                                onChange={e => updateCard(i, { body: e.target.value })} placeholder="Card text (optional), e.g. Desert Safari from AED 99"
                                aria-invalid={c.body.length > CARD_BODY_MAX || undefined} />
                              <div className={s.labelRow}><span className={s.note}>Optional · variables allowed</span><Counter n={c.body.length} max={CARD_BODY_MAX} /></div>
                            </div>
                            {phs.map(ph => (
                              <div key={ph} className={s.varRow}>
                                <span className={s.varChip}>{`{{${ph}}}`}</span>
                                <Input aria-label={`Card ${i + 1} example for ${ph}`} value={c.examples[ph] || ''} onChange={e => updateCard(i, { examples: { ...c.examples, [ph]: e.target.value } })} placeholder={`e.g. value for ${ph}`} />
                              </div>
                            ))}
                            {cardBtnLayout.map((L, k) => {
                              const v = c.buttons[k] || {};
                              return (
                                <div key={k} className={s.itemGrid}>
                                  {L.type === 'quick_reply' ? (
                                    <Input aria-label={`Card ${i + 1} button ${k + 1} label`} value={v.value || ''} onChange={e => updateCardButton(i, k, { value: e.target.value })} placeholder={`Button ${k + 1} label, e.g. More info`} maxLength={BTN_TEXT_MAX} />
                                  ) : (
                                    <>
                                      <Input aria-label={`Card ${i + 1} button ${k + 1} text`} value={v.text || ''} onChange={e => updateCardButton(i, k, { text: e.target.value })} placeholder={`Button ${k + 1} text, e.g. Book now`} maxLength={BTN_TEXT_MAX} />
                                      <Input aria-label={`Card ${i + 1} button ${k + 1} ${L.sub_type === 'phone' ? 'phone' : 'link'}`} value={v.value || ''} onChange={e => updateCardButton(i, k, { value: e.target.value })}
                                        placeholder={L.sub_type === 'phone' ? '+971500000000' : (L.type === 'url_dynamic' ? 'https://www.raynatours.com/{{1}}' : 'https://…')} />
                                      {L.type === 'url_dynamic' && <Input className={s.spanAll} aria-label={`Card ${i + 1} button ${k + 1} example`} value={v.example || ''} onChange={e => updateCardButton(i, k, { example: e.target.value })} placeholder="Example for {{1}}, e.g. dubai/desert-safari" />}
                                    </>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </Section>
              ) : (
                /* 4 — Buttons */
                <Section n={4} title="Buttons" hint={`Optional · up to ${BTN_MAX}`} done={buttons.length > 0}>
                  {buttons.length === 0 && <div className={s.empty}>No buttons yet. Add a website link, phone number or quick reply.</div>}
                  {buttons.map((b, i) => (
                    <div key={i} className={s.item}>
                      <div className={s.itemHead}>
                        <span className={s.itemTitle} style={{ minWidth: 64 }}>Button {i + 1}</span>
                        <Select aria-label={`Button ${i + 1} type`} style={{ flex: 1 }}
                          value={b.type === 'call_to_action' ? b.sub_type : b.type}
                          onChange={e => {
                            const v = e.target.value;
                            updateButton(i, v === 'url' || v === 'phone'
                              ? { ...BLANK_BTN, type: 'call_to_action', sub_type: v }
                              : { ...BLANK_BTN, type: v, sub_type: v === 'quick_reply' ? 'text' : 'url' });
                          }}>
                          <option value="quick_reply">Quick reply</option>
                          <option value="url">Website link</option>
                          <option value="url_dynamic">Website link with {'{{1}}'}</option>
                          <option value="phone">Call phone number</option>
                        </Select>
                        <Button icon size="sm" variant="ghost" aria-label={`Remove button ${i + 1}`} onClick={() => removeButton(i)}><Trash2 size={14} /></Button>
                      </div>
                      <div className={s.itemGrid}>
                        {b.type === 'quick_reply' ? (
                          <Input aria-label={`Button ${i + 1} label`} value={b.value} onChange={e => updateButton(i, { value: e.target.value })} placeholder="Label, e.g. View deals" maxLength={BTN_TEXT_MAX} />
                        ) : (
                          <>
                            <Input aria-label={`Button ${i + 1} text`} value={b.text} onChange={e => updateButton(i, { text: e.target.value })} placeholder="Text, e.g. Book now" maxLength={BTN_TEXT_MAX} />
                            <Input aria-label={`Button ${i + 1} ${b.sub_type === 'phone' ? 'phone' : 'link'}`} value={b.value} onChange={e => updateButton(i, { value: e.target.value })}
                              placeholder={b.sub_type === 'phone' ? '+971500000000' : (b.type === 'url_dynamic' ? 'https://…/track/{{1}}' : 'https://…')} />
                            {b.type === 'url_dynamic' && <Input className={s.spanAll} aria-label={`Button ${i + 1} example`} value={b.example} onChange={e => updateButton(i, { example: e.target.value })} placeholder="Example for {{1}}, e.g. RT-1001" />}
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                  <div><Button size="sm" onClick={addButton} disabled={buttons.length >= BTN_MAX}><Plus size={13} aria-hidden="true" /> Add button</Button></div>
                </Section>
              )}
            </>
          )}
        </div>

        {/* Live preview */}
        <aside className={s.aside} aria-label="WhatsApp preview">
          <div className={s.asideLabel}><span>Preview</span><span>{f.name || 'untitled'}</span></div>
          <div className={s.phone}>
            <div className={s.screen}>
              <div className={s.chatTop}>
                <span className={s.avatar}>R</span>
                <div><div className={s.chatName}>Rayna Tours</div><div className={s.chatSub}>{channelName || 'Business account'}</div></div>
              </div>
              <div className={s.chat}>
                <span className={s.day}>Today</span>
                {isAuth ? (
                  <div className={s.bubble}>
                    <div className={s.text}><strong>123456</strong> is your verification code.{f.add_security_recommendation ? ' For your security, do not share this code.' : ''}</div>
                    {Number(f.code_expiration_minutes) > 0 && <div className={s.foot}>This code expires in {f.code_expiration_minutes} minutes.</div>}
                    <div className={s.meta}>10:30</div>
                    <div className={s.btns}><PreviewButton kind="otp" label="Copy code" /></div>
                  </div>
                ) : (
                  <>
                    <div className={s.bubble}>
                      {isMedia && <PreviewMedia kind={mediaKind} url={f.media_file} />}
                      <div className={s.text}><PreviewText text={f.body} examples={examples} empty="Your message appears here…" /></div>
                      {!isCarousel && f.footer_text.trim() && <div className={s.foot}>{f.footer_text}</div>}
                      <div className={s.meta}>10:30</div>
                      {!isCarousel && buttons.length > 0 && (
                        <div className={s.btns}>{buttons.map((b, i) => <PreviewButton key={i} kind={btnPreviewKind(b)} label={btnPreviewLabel(b)} />)}</div>
                      )}
                    </div>
                    {isCarousel && (
                      <>
                        <div className={s.carousel}>
                          {cards.map((c, i) => (
                            <div key={i} className={s.cCard}>
                              <PreviewMedia kind={cardFormat} url={c.media_file} />
                              <div className={s.text}><PreviewText text={c.body} examples={c.examples} empty={`Card ${i + 1}`} /></div>
                              {cardBtnLayout.length > 0 && (
                                <div className={s.btns}>
                                  {cardBtnLayout.map((L, k) => {
                                    const v = c.buttons[k] || {};
                                    return <PreviewButton key={k} kind={L.type === 'quick_reply' ? 'quick_reply' : L.sub_type === 'phone' ? 'phone' : 'url'} label={(L.type === 'quick_reply' ? v.value : v.text) || `Button ${k + 1}`} />;
                                  })}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                        {cards.length > 1 && <span className={s.swipe}>← swipe →</span>}
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
          <span className={s.asideNote}>Approximate preview. Variables show their example values; WhatsApp’s final layout may differ slightly.</span>
        </aside>
      </div>

      <div className={s.footer}>
        {missing.length ? (
          <div className={s.missing}><CircleAlert size={14} aria-hidden="true" /> Still needed: {missing.map(m => <span key={m} className={s.missChip}>{m}</span>)}</div>
        ) : (
          <span className={s.ready}><CheckCircle2 size={15} aria-hidden="true" /> Ready to submit</span>
        )}
        <button type="button" onClick={submit} disabled={!canSubmit} className={s.submit}>
          {submitting ? <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} aria-hidden="true" /> : <MessageSquarePlus size={15} aria-hidden="true" />}
          {submitting ? 'Submitting…' : 'Submit for Meta review'}
        </button>
      </div>

      {result && (
        <div className={cx(s.result, result.ok ? s.ok : s.bad)} role="status">
          <div className={s.resultHead}>
            {result.ok ? <CheckCircle2 size={16} aria-hidden="true" /> : <XCircle size={16} aria-hidden="true" />}
            {result.ok ? 'Template submitted to Meta' : 'Submission failed'}
          </div>
          {result.ok ? (
            <>
              <div className={s.kv}>
                <div className={s.kvItem}>Template ID<code>{result.data?.template_id}</code></div>
                <div className={s.kvItem}>Meta ID<code>{result.data?.meta_id}</code></div>
                <div className={s.kvItem}>Status<strong>{result.statusData?.meta_status || result.data?.meta_status}</strong></div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Button size="sm" onClick={checkStatus}><RefreshCw size={13} aria-hidden="true" /> Refresh status</Button>
                {result.statusError && <span className="ui-err">{result.statusError}</span>}
              </div>
            </>
          ) : (
            <div className="ui-err">{result.error}</div>
          )}
        </div>
      )}
    </div>
  );
}
