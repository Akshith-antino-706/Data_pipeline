'use client';

/**
 * Carousel cards for a journey WhatsApp node.
 *
 * Reads the picked template from ChatHead's templates/get (via /templates/:id/details) and,
 * when it is a carousel, shows every card: its image, body and buttons. The sender builds each
 * recipient's .data row from the same API, so a template whose cards carry public image links
 * needs nothing here. A field is filled only to:
 *   • replace a card's image (required when ChatHead only has a Meta upload handle for it), or
 *   • set the link path of a url_dynamic button.
 *
 * value / onChange: the node's waCards — per-card overrides, index = card; null = none.
 * onFormat: reports the template's real format so the editor can hide options that don't
 *           apply to a carousel (e.g. the .data contents picker).
 */
import { useEffect, useId, useState } from 'react';
import { getWhatsAppTemplateDetails } from '@/lib/api';
import { WaImageUpload } from './WaImageUpload';
import type { TplId, WaCardOverride } from '@/types/f1Journeys';

export interface WaTemplateCardButton { index: number; type: string; subType: string; text: string; value: string; dynamic: boolean }
export interface WaTemplateCard { index: number; headerFormat: string; media: string | null; mediaIsUrl: boolean; body: string; buttons: WaTemplateCardButton[] }
export interface WaTemplateDetails { id: number; name: string; formate: string; vars: string[]; cards: WaTemplateCard[] }

type Cards = (WaCardOverride | null)[] | null | undefined;

export interface WaCarouselCardsProps {
  templateId: TplId | string | null | undefined;
  value: Cards;
  onChange: (cards: (WaCardOverride | null)[] | null) => void;
  onFormat?: (format: 'carousel' | 'standard') => void;
}

export const isHttpUrl = (v: unknown): boolean => /^https?:\/\/\S+$/i.test(String(v ?? '').trim());
const relativeUrl = (v: unknown): string => String(v ?? '').trim().replace(/^https?:\/\/[^/]+\/?/i, '');

/** The image a card will send: the node's own link, else the template's when it is a link. */
export function cardImage(card: WaTemplateCard, o: WaCardOverride | null | undefined): string {
  if (isHttpUrl(o?.media)) return String(o?.media).trim();
  return card.mediaIsUrl && card.media ? card.media : '';
}

/** One sample .data row, exactly as the sender writes it (cards numbered from 0). */
export function sampleRow(details: WaTemplateDetails, cards: Cards): Record<string, string> {
  const row: Record<string, string> = { id: '1', d: '9715XXXXXXXX', name: '<contact name>' };
  details.cards.forEach(card => {
    const o = cards?.[card.index];
    row[`c${card.index}_media`] = cardImage(card, o) || '<missing image>';
    card.buttons.forEach(b => {
      if (b.dynamic) row[`c${card.index}_${b.index}_url`] = relativeUrl(o?.urls?.[String(b.index)]) || '<missing link>';
    });
  });
  for (const v of details.vars) row[v] = `<${v}>`;
  return row;
}

/** Problems that would block the send — shown inline and used to warn before saving. */
export function carouselProblems(details: WaTemplateDetails, cards: Cards): string[] {
  const out: string[] = [];
  for (const card of details.cards) {
    const o = cards?.[card.index];
    if (!cardImage(card, o)) out.push(`Card ${card.index + 1} needs an image URL`);
    for (const b of card.buttons) {
      if (b.dynamic && !relativeUrl(o?.urls?.[String(b.index)])) out.push(`Card ${card.index + 1} button "${b.text || b.index + 1}" needs a link`);
    }
  }
  return out;
}

const label: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: 'var(--text-tertiary)', letterSpacing: '0.06em', textTransform: 'uppercase' };
const ctrl: React.CSSProperties = {
  padding: '7px 9px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-secondary)',
  color: 'var(--text-primary)', fontSize: 12, width: '100%', boxSizing: 'border-box',
};
const help: React.CSSProperties = { fontSize: 11, color: 'var(--text-tertiary)' };
const bad: React.CSSProperties = { fontSize: 11, color: 'var(--danger, #DC2626)' };

export default function WaCarouselCards({ templateId, value, onChange, onFormat }: WaCarouselCardsProps) {
  const uid = useId();
  const id = templateId == null || templateId === '' ? '' : String(templateId);
  // Result kept per template id, so a new id needs no reset inside the effect: until its own
  // result lands, the stored one belongs to another id and reads as "loading".
  const [got, setGot] = useState<{ id: string; details?: WaTemplateDetails; error?: string }>({ id: '' });

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    (getWhatsAppTemplateDetails(id) as Promise<{ success?: boolean; data?: WaTemplateDetails; error?: string }>)
      .then(r => {
        if (cancelled) return;
        if (r?.data) { setGot({ id, details: r.data }); onFormat?.(r.data.formate === 'carousel' ? 'carousel' : 'standard'); }
        else setGot({ id, error: r?.error || 'Template details unavailable' });
      })
      .catch((e: Error) => { if (!cancelled) setGot({ id, error: e.message }); });
    return () => { cancelled = true; };
    // onFormat is a callback prop — re-running for a new function identity would refetch on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!id) return null;
  if (got.id !== id) return <div style={help}>Checking template…</div>;
  if (got.error) return <div style={help}>Couldn&apos;t read this template&apos;s cards from ChatHead ({got.error}). A carousel template is re-checked when the journey sends.</div>;
  const details = got.details;
  if (!details || details.formate !== 'carousel') return null;

  const update = (ci: number, patch: (o: WaCardOverride) => WaCardOverride) => {
    const next: (WaCardOverride | null)[] = details.cards.map((_, i) => value?.[i] ?? null);
    const o = patch({ ...(next[ci] || {}) });
    const urls = Object.fromEntries(Object.entries(o.urls || {}).filter(([, v]) => v != null && String(v).trim() !== ''));
    const media = o.media && String(o.media).trim() ? String(o.media).trim() : null;
    next[ci] = media || Object.keys(urls).length ? { ...(media ? { media } : {}), ...(Object.keys(urls).length ? { urls } : {}) } : null;
    onChange(next.some(Boolean) ? next : null);
  };
  const problems = carouselProblems(details, value);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }} role="group" aria-labelledby={`${uid}-title`}>
      <div>
        <div id={`${uid}-title`} style={label}>Carousel cards ({details.cards.length})</div>
        <div style={help}>Images and buttons come from the approved template. Fill a field only to replace a card&apos;s image or to set a dynamic link.</div>
      </div>

      {details.cards.map(card => {
        const o = value?.[card.index] || null;
        const img = cardImage(card, o);
        const mediaId = `${uid}-media-${card.index}`;
        return (
          <div key={card.index} data-testid={`wa-card-${card.index}`}
            style={{ display: 'flex', gap: 10, padding: 10, borderRadius: 10, background: 'var(--sunken, var(--bg-secondary))', alignItems: 'flex-start' }}>
            <div style={{ width: 72, height: 72, flex: '0 0 72px', borderRadius: 8, overflow: 'hidden', background: 'var(--bg-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {img
                ? <img src={img} alt={`Card ${card.index + 1} image`} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                : <span style={{ ...help, textAlign: 'center', padding: 4 }}>No image</span>}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>Card {card.index + 1}{card.body ? ` — ${card.body}` : ''}</div>
              <label htmlFor={mediaId} style={help}>
                Image URL{card.mediaIsUrl ? ' (optional — replaces the template image)' : ' (required — ChatHead has no public image for this card)'}
              </label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                <input id={mediaId} type="url" style={ctrl} value={o?.media || ''}
                  placeholder={card.mediaIsUrl && card.media ? card.media : 'https://…'}
                  onChange={e => update(card.index, x => ({ ...x, media: e.target.value }))} />
                <WaImageUpload onUploaded={url => update(card.index, x => ({ ...x, media: url }))} />
              </div>
              {!img && <span style={bad}>This card needs an image URL.</span>}
              {o?.media && !isHttpUrl(o.media) && <span style={bad}>Enter a full https:// link.</span>}
              {card.buttons.map(b => {
                if (!b.dynamic) {
                  return <div key={b.index} style={{ ...help, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={b.value}>
                    Button “{b.text || b.value}”{b.subType === 'url' && b.value ? ` → ${b.value}` : ''}
                  </div>;
                }
                const urlId = `${uid}-url-${card.index}-${b.index}`;
                const v = o?.urls?.[String(b.index)] || '';
                return (
                  <div key={b.index} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <label htmlFor={urlId} style={help}>Button “{b.text}” link path (fills {'{{1}}'} in {b.value})</label>
                    <input id={urlId} style={ctrl} value={v} placeholder="dubai/desert-safari"
                      onChange={e => update(card.index, x => ({ ...x, urls: { ...(x.urls || {}), [String(b.index)]: e.target.value } }))} />
                    {!relativeUrl(v) && <span style={bad}>This button needs a link.</span>}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      {problems.length > 0 && (
        <div role="alert" style={bad}>The journey can&apos;t start until this is fixed: {problems.join('; ')}.</div>
      )}

      <div>
        <div style={label}>Sample .data row</div>
        <pre data-testid="wa-carousel-sample" style={{ margin: 0, padding: 8, borderRadius: 8, background: 'var(--bg-secondary)', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--text-secondary)' }}>
          {JSON.stringify(sampleRow(details, value))}
        </pre>
      </div>
    </div>
  );
}
