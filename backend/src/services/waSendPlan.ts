/**
 * Which .data shape a WhatsApp send uses — decided from ChatHead's templates/get, not from
 * anything saved on the journey node.
 *
 *   standard  → today's row (img, 0_url, resolver vars per waDataMode). Unchanged.
 *   carousel  → c{i}_media (+ c{i}_{j}_url, + the template's vars); see ChatHeadV1Service.
 *   blocked   → a carousel that can't be sent (card with no usable image / dynamic button with
 *               no URL). The caller logs action_blocked and advances — WhatsApp would reject it.
 *   retry     → templates/get failed for a node saved as a carousel. The caller sends nothing
 *               and leaves the entries due, so the next engine pass tries again.
 *
 * Off unless WA_JOURNEY_CAROUSEL=true: with the flag off every send is 'standard' and no lookup
 * is made, so existing journeys behave exactly as before.
 *
 * A lookup failure on a node NOT saved as a carousel falls back to 'standard' — the same file
 * every such node sends today — so a ChatHead hiccup can never stop a normal template.
 */
import ChatHeadV1Service from './ChatHeadV1Service.js';
import { resolveCarousel } from '../utils/waCarousel.js';
import type { CarouselSpec, WaCardOverride } from '../types/servicesChatHead.js';

export type WaSendPlan =
  | { kind: 'standard' }
  | { kind: 'carousel'; carousel: CarouselSpec }
  | { kind: 'blocked'; reason: 'carousel_media_missing' | 'carousel_url_missing'; card: number; button?: number }
  | { kind: 'retry'; reason: 'template_lookup_failed'; error: string };

export const waCarouselEnabled = (): boolean => process.env.WA_JOURNEY_CAROUSEL === 'true';

export interface WaSendPlanInput {
  templateId: string | number | null | undefined;
  /** What the editor saved when the template was picked — used only if ChatHead can't be reached. */
  savedFormat?: string | null;
  /** Per-card overrides saved on the node (index = card). */
  cards?: (WaCardOverride | null)[] | null;
}

export async function planWaSend({ templateId, savedFormat, cards }: WaSendPlanInput): Promise<WaSendPlan> {
  if (!waCarouselEnabled() || templateId == null || templateId === '') return { kind: 'standard' };

  let details;
  try {
    details = await ChatHeadV1Service.fetchTemplateDetails(templateId);
  } catch (err) {
    if (savedFormat === 'carousel') return { kind: 'retry', reason: 'template_lookup_failed', error: (err as Error).message };
    return { kind: 'standard' };
  }

  if (details.formate !== 'carousel') return { kind: 'standard' };
  const r = resolveCarousel(details, cards);
  if (r.error) return { kind: 'blocked', ...r.error };
  return { kind: 'carousel', carousel: r.spec };
}

// ── Send type: broadcast (default) vs single ───────────────────────────────────────────────
// A WhatsApp node can send as a BROADCAST (one .data file + one ChatHead broadcast per batch —
// every journey today) or SINGLE (one ChatHead single-send call per contact, the endpoint the
// OTP journey 549 uses). Single is off unless WA_JOURNEY_SINGLE_SEND=true; with the flag off a
// node set to single sends as a broadcast, exactly as it would have before this option existed.

export const waSingleEnabled = (): boolean => process.env.WA_JOURNEY_SINGLE_SEND === 'true';

/** True when this node should send one contact at a time. */
export const isSingleSend = (mode: unknown): boolean => waSingleEnabled() && mode === 'single';

// ChatHead channel id → the channel's WhatsApp number (the single-send URL path). Only channel
// 191 is known to have the endpoint; WA_SINGLE_SEND_NUMBERS="191:97142087412,40:…" adds more.
const DEFAULT_SINGLE_NUMBERS: Record<string, string> = { '191': '97142087412' };
export function singleSendNumber(channelId: unknown): string | null {
  const map: Record<string, string> = { ...DEFAULT_SINGLE_NUMBERS };
  for (const pair of String(process.env.WA_SINGLE_SEND_NUMBERS || '').split(',')) {
    const [ch, num] = pair.split(':').map(s => s.trim());
    if (ch && num) map[ch] = num.replace(/\D/g, '');
  }
  return map[String(channelId ?? '').trim()] || null;
}

export type WaSinglePlan =
  | { kind: 'single'; number: string; templateCode: string; varNames: string[]; dynamicButton: boolean }
  | { kind: 'blocked'; reason: 'single_send_unsupported_channel' | 'single_carousel_dynamic_button'; channelId?: string }
  | { kind: 'retry'; reason: 'template_lookup_failed'; error: string };

/**
 * What a single send of this template needs: the channel number, the template_code, the body
 * variable names in order, and whether a url_dynamic button needs a value. Per node, not per
 * contact — the per-contact values come from singleSendParams.
 */
export async function planWaSingle({ templateId, channelId }: { templateId: string | number; channelId: string | number | null | undefined }): Promise<WaSinglePlan> {
  const number = singleSendNumber(channelId);
  if (!number) return { kind: 'blocked', reason: 'single_send_unsupported_channel', channelId: String(channelId ?? '') };
  let details;
  try {
    details = await ChatHeadV1Service.fetchTemplateDetails(templateId);
  } catch (err) {
    return { kind: 'retry', reason: 'template_lookup_failed', error: (err as Error).message };
  }
  // A carousel card's dynamic link has no known single-send parameter — don't guess one.
  if (details.formate === 'carousel' && details.cards.some(c => c.buttons.some(b => b.dynamic))) {
    return { kind: 'blocked', reason: 'single_carousel_dynamic_button' };
  }
  return {
    kind: 'single', number, templateCode: details.name, varNames: details.vars,
    dynamicButton: details.formate !== 'carousel' && details.buttons.some(b => b.dynamic),
  };
}

/**
 * One contact's template_vars[] / template_button_vars[] from the resolved .data values
 * (buildWaVars output). A missing value is reported instead of sent blank — WhatsApp rejects
 * an empty parameter.
 */
export function singleSendParams(
  plan: Extract<WaSinglePlan, { kind: 'single' }>,
  vars: Record<string, unknown>,
): { templateVars: string[]; buttonVars: string[]; missing?: undefined } | { missing: string[] } {
  const val = (k: string) => (vars[k] == null ? '' : String(vars[k]).trim());
  const missing: string[] = [];
  const templateVars = plan.varNames.map(k => { const v = val(k); if (!v) missing.push(k); return v; });
  const buttonVars: string[] = [];
  if (plan.dynamicButton) {
    const path = val('0_url').replace(/^https?:\/\/[^/]+\/?/i, '');
    if (!path) missing.push('0_url'); else buttonVars.push(path);
  }
  return missing.length ? { missing } : { templateVars, buttonVars };
}
