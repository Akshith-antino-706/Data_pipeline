/**
 * BullMQ workers for journey-driven sends.
 *
 * Each job carries the full context the worker needs to render + send + log
 * + advance the journey entry, so workers don't need to re-fetch journey
 * structure or recipient identity from the DB on every job.
 *
 * Job payload (all required unless noted):
 *   {
 *     entryId, customerId, journeyId, nodeId, runId,
 *     channel:        'email' | 'whatsapp' | 'sms',
 *     templateId:     content_templates.id
 *     htmlTemplateId: email_html_templates.id (email channel only — fallback)
 *     name, email, phone,
 *     track:          'indian' | 'rest' | 'all',
 *   }
 * The journey graph (nodes/edges) is NOT in the payload — workers load it once
 * per journey via getJourneyGraph() and cache it in-process (see below).
 */
import { Worker } from 'bullmq';
import type { Job } from 'bullmq';
import type { Pool } from 'pg';
import type {
  ChannelSendResult, GtmJourneyJobData, JourneyEdge, JourneyNode, JourneyNodeMap,
  JourneySendJobData, JourneyWorkers, WelcomeJobData,
} from '../../types/queueJobs.js';
import type { PlaceholderAffinity } from '../../types/utilsPlaceholder.js';
import type { HydratedProduct } from '../../types/productsReco.js';
import { getConnection } from './index.js';
import db from '../../config/database.js';
import EmailRenderer from '../EmailRenderer.js';
import GupshupService from '../GupshupService.js';
import ChatHeadV1Service from '../ChatHeadV1Service.js';
import { isSingleSend, planWaSend, planWaSingle, singleSendParams } from '../waSendPlan.js';
import type { WaSendPlan, WaSinglePlan } from '../waSendPlan.js';
import { buildWaVars, withWaUtm, RCS_DATA_KEYS } from '../../utils/placeholderResolver.js';
import { getAffinityVars, usesAffinity, fillAffinityVars } from '../affinityVars.js';
import { ChatheadEmailChannel } from '../channels/ChatheadEmailChannel.js';
import { sendJourneyEmail } from '../channels/JourneyEmailSender.js';
import JourneyService, { getOrGenerateNodeEmail } from '../JourneyService.js';
import { SendTrackService } from '../SendTrackService.js';
import { injectClickTracking, injectOpenPixel } from '../../utils/emailTracking.js';
import WelcomeEmailService from '../WelcomeEmailService.js';
import GtmJourneyService from '../GtmJourneyService.js';
import { isEmailAllowed } from '../../utils/emailAllowlist.js';
import { reserveSend, releaseSend, reserveWaSend, releaseWaSend } from '../../utils/emailFrequencyCap.js';
import { buildReviewUrl } from '../../utils/reviewUrl.js';
import { isDailyOfferHtml, personalizeDailyOffer, type PersonalizedOffer } from '../dailyOffer/sendTime.js';

interface JourneyGraph { edges: JourneyEdge[]; nodeMap: JourneyNodeMap }
interface CachedJourneyGraph extends JourneyGraph { at: number }
interface JourneyFlowGraphRow { nodes: JourneyNode[] | null; edges: JourneyEdge[] | null }
interface EntryStateRow { current_node_id: string | null; status: string }
interface ContactStatusRow { email_unsubscribe: string | null; booking_status: string | null }
interface RecommendationTypeRow { recommendation_type: string | null }
interface LiquidContactRow { id: string | number; name: string | null; email: string | null; city: string | null }
interface WaUnsubscribeRow { wa_unsubscribe: string | null }
interface EmailUnsubscribeRow { email_unsubscribe: string | null }
interface RcsUnsubscribeRow { wa_unsubscribe: string | null; email_unsubscribe: string | null }
interface TemplateBodyRow { body: string | null }
interface HtmlTemplateIdRow { html_template_id: number | null }
interface HasActiveRow { has_active: boolean }
interface HasAnyRow { has_any: boolean }
/** Shape returned by RecommendationRenderer.injectPerUserProducts that this file reads. */
interface InjectedProductsResult { html?: string; productsUsed?: HydratedProduct[]; source?: string; fromCache?: boolean }
/** JourneyService.calculateNextFireAt as invoked here (third arg passed by _logAndAdvance). */
interface NextFireAtCalculator {
  calculateNextFireAt(node: JourneyNode | undefined, fromTime: Date, testIntervalMin?: number | null): ReturnType<typeof JourneyService.calculateNextFireAt>;
}

// ── Per-journey graph cache ──
// Workers need the journey's nodes+edges only to advance an entry after a send.
// We no longer ship the full graph inside every job payload — that bloated Redis
// (~8 KB × ~1.3M jobs ≈ 6–10 GB, well over the 3 GB cap, causing OOM during big
// broadcasts). Instead load the graph once per journey and cache it in-process
// with a short TTL so structural edits still propagate within a minute.
const _graphCache = new Map<string, CachedJourneyGraph>(); // journeyId → { at, edges, nodeMap }
const GRAPH_TTL_MS = 60_000;
async function getJourneyGraph(journeyId: string): Promise<JourneyGraph> {
  const hit = _graphCache.get(journeyId);
  if (hit && (Date.now() - hit.at) < GRAPH_TTL_MS) return hit;
  const { rows: [jf] } = await (db as Pool).query<JourneyFlowGraphRow>(
    'SELECT nodes, edges FROM journey_flows WHERE journey_id = $1', [journeyId]
  );
  const nodeMap: JourneyNodeMap = {};
  for (const n of (jf?.nodes || [])) nodeMap[n.id] = n;
  const entry: CachedJourneyGraph = { at: Date.now(), edges: jf?.edges || [], nodeMap };
  _graphCache.set(journeyId, entry);
  return entry;
}
// Prefer the graph embedded in legacy in-flight jobs (during a rolling deploy);
// otherwise load+cache from the DB. New jobs no longer carry edges/nodes.
async function _resolveGraph(d: JourneySendJobData): Promise<JourneyGraph> {
  if (d.edges && d.nodes) return { edges: d.edges, nodeMap: d.nodes };
  return getJourneyGraph(d.journeyId);
}

// Throughput tuning — adjust per provider's actual limits.
const EMAIL_CONCURRENCY = parseInt(process.env.JOURNEY_EMAIL_CONCURRENCY || '20');
const EMAIL_RATE_MAX    = parseInt(process.env.JOURNEY_EMAIL_RATE_MAX    || '50');
const EMAIL_RATE_WINDOW = parseInt(process.env.JOURNEY_EMAIL_RATE_WINDOW || '1000');  // ms

// JOURNEY_EMAIL_RATE_AT_SEND=true: the EMAIL_RATE_MAX / EMAIL_RATE_WINDOW limit applies only
// to jobs that really send, right before the send, instead of to every job the worker picks
// up. With the BullMQ limiter a job skipped in a few ms (entry exited / paused / day crossed)
// used a slot as if it had sent, so a queue of dead jobs drained at the send rate and held
// every journey behind it for hours.
const EMAIL_RATE_AT_SEND = process.env.JOURNEY_EMAIL_RATE_AT_SEND === 'true';
let _nextEmailSlot = 0;
/** Wait for the next send slot: at most EMAIL_RATE_MAX sends per EMAIL_RATE_WINDOW in this process. */
export async function emailSendGate(now: () => number = Date.now): Promise<void> {
  const gap = EMAIL_RATE_WINDOW / Math.max(1, EMAIL_RATE_MAX);
  const t = now();
  const slot = Math.max(t, _nextEmailSlot);
  _nextEmailSlot = slot + gap;
  if (slot > t) await new Promise(r => setTimeout(r, slot - t));
}

const WA_CONCURRENCY    = parseInt(process.env.JOURNEY_WA_CONCURRENCY    || '10');
const WA_RATE_MAX       = parseInt(process.env.JOURNEY_WA_RATE_MAX       || '20');
const WA_RATE_WINDOW    = parseInt(process.env.JOURNEY_WA_RATE_WINDOW    || '1000');

const SMS_ENABLED       = process.env.JOURNEY_SMS_ENABLED === 'true';
const RCS_ENABLED       = process.env.JOURNEY_RCS_ENABLED === 'true';

// Throttle auto-processJourney calls: one trigger per journey per 20 seconds max
const _processThrottle = new Map<string, number>(); // journeyId → lastTriggerMs
function _scheduleProcess(journeyId: string, nextNodeType: string | undefined): void {
  // Wait nodes handle their own timing via next_fire_at — no need to trigger immediately
  if (nextNodeType === 'wait') return;
  const now = Date.now();
  const last = _processThrottle.get(journeyId) || 0;
  if (now - last < 20_000) return;
  _processThrottle.set(journeyId, now);
  // Fire async after a short settle delay so concurrent workers can finish advancing
  setTimeout(() => {
    JourneyService.processJourney(journeyId)
      .catch((e: Error) => console.error(`[Worker] Auto-process j${journeyId} failed: ${e.message}`));
  }, 2000);
}

let _workers: JourneyWorkers | null = null;

// Opt-out flags are stored as 'Yes', 'yes', 'YES' or 'Y' depending on which sync wrote
// them. Treat all of those as opted out.
function isYes(v: unknown): boolean {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'yes' || s === 'y';
}

/** Start all journey workers in this process. Idempotent — safe to call once at boot. */
export function startWorkers(): JourneyWorkers {
  if (_workers) return _workers;
  const connection = getConnection();

  const email = new Worker<JourneySendJobData>('journey-email', processEmail, {
    connection,
    concurrency: EMAIL_CONCURRENCY,
    // With EMAIL_RATE_AT_SEND the limit is applied by emailSendGate() before each real send.
    ...(EMAIL_RATE_AT_SEND ? {} : { limiter: { max: EMAIL_RATE_MAX, duration: EMAIL_RATE_WINDOW } }),
  });

  const wa = new Worker<JourneySendJobData>('journey-wa', processWA, {
    connection,
    concurrency: WA_CONCURRENCY,
    limiter: { max: WA_RATE_MAX, duration: WA_RATE_WINDOW },
  });

  const sms = new Worker<JourneySendJobData>('journey-sms', SMS_ENABLED ? processSMS : processSMSDisabled, {
    connection,
    concurrency: 5,
    limiter: { max: 10, duration: 1000 },
  });

  const rcs = new Worker<JourneySendJobData>('journey-rcs', RCS_ENABLED ? processRCS : processRCSDisabled, {
    connection,
    concurrency: 5,
    limiter: { max: 10, duration: 1000 },
  });

  // GTM event → welcome email (delayed job; durable replacement for setTimeout).
  // Rate-limited so a traffic spike can't blast the email provider.
  const welcome = new Worker<WelcomeJobData>('welcome-email', processWelcome, {
    connection,
    concurrency: 3,
    limiter: { max: 5, duration: 1000 },   // ≤5 welcome emails/sec
  });

  // GTM (event-triggered) journey → per-user welcome-style email (delayed, rate-limited)
  const gtmJourney = new Worker<GtmJourneyJobData>('gtm-journey', processGtmJourney, {
    connection,
    concurrency: EMAIL_CONCURRENCY,
    limiter: { max: EMAIL_RATE_MAX, duration: EMAIL_RATE_WINDOW },
  });

  // After all retries exhausted: advance the entry so it doesn't block forever.
  // Shared handler used by email, wa, and sms queues.
  const _onExhausted = (channel: string) => async (job: Job<JourneySendJobData> | undefined, err: Error): Promise<void> => {
    const attempts = job?.opts?.attempts || 3;
    console.error(`[Worker:${channel}] job ${job?.id} EXHAUSTED (${job?.attemptsMade}/${attempts}): ${err.message}`);
    if ((job?.attemptsMade as number) >= attempts && job?.data?.entryId) {
      const d = (job as Job<JourneySendJobData>).data;
      try {
        await (db as Pool).query(
          `INSERT INTO journey_events (entry_id, node_id, event_type, channel, details)
           VALUES ($1, $2, 'action_failed', $3, $4)`,
          [d.entryId, d.nodeId, channel, JSON.stringify({ reason: 'all_retries_exhausted', error: err.message })]
        );
        const { edges, nodeMap } = await _resolveGraph(d);
        const outEdge = edges.find((e: JourneyEdge) => e.source === d.nodeId);
        if (outEdge) {
          const nextNode = nodeMap[outEdge.target];
          const nextFireAt = JourneyService.calculateNextFireAt(nextNode, new Date());
          const { rowCount } = await (db as Pool).query(
            `UPDATE journey_entries
             SET current_node_id = $1, bullmq_job_id = NULL,
                 last_run_id = NULL, last_enqueued_at = NULL,
                 next_fire_at = $3
             WHERE entry_id = $2 AND current_node_id = $4`,
            [outEdge.target, d.entryId, nextFireAt, d.nodeId]
          );
          if (rowCount === 0) {
            console.log(`[Worker:${channel}] Stale exhausted job skipped for entry=${d.entryId} node=${d.nodeId}`);
          }
        } else {
          const { rowCount } = await (db as Pool).query(
            `UPDATE journey_entries SET status = 'completed', completed_at = NOW(), bullmq_job_id = NULL
             WHERE entry_id = $1 AND current_node_id = $2`,
            [d.entryId, d.nodeId]
          );
          if ((rowCount as number) > 0) await _checkJourneyCompletion(d.journeyId);
        }
        console.log(`[Worker:${channel}] entry=${d.entryId} advanced after all retries exhausted`);
      } catch (advErr) {
        console.error(`[Worker:${channel}] failed to advance entry ${d.entryId}: ${(advErr as Error).message}`);
      }
    }
  };

  email.on('failed', _onExhausted('email'));
  wa.on('failed',    _onExhausted('whatsapp'));
  sms.on('failed',   _onExhausted('sms'));
  rcs.on('failed',   _onExhausted('rcs'));

  welcome.on('error', (err: Error) => console.error(`[Worker:welcome] worker error: ${err.message}`));
  welcome.on('failed', (job, err) => console.error(`[Worker:welcome] job ${job?.id} failed: ${err.message}`));
  gtmJourney.on('error', (err: Error) => console.error(`[Worker:gtmJourney] worker error: ${err.message}`));
  gtmJourney.on('failed', (job, err) => console.error(`[Worker:gtmJourney] job ${job?.id} failed: ${err.message}`));

  for (const w of [email, wa, sms, rcs]) {
    w.on('error', (err) => {
      console.error(`[Worker:${w.name}] worker error: ${err.message}`);
    });
  }

  _workers = { email, wa, sms, rcs, welcome, gtmJourney };
  console.log(`[Workers] Started — email(c=${EMAIL_CONCURRENCY},r=${EMAIL_RATE_MAX}/${EMAIL_RATE_WINDOW}ms) wa(c=${WA_CONCURRENCY},r=${WA_RATE_MAX}/${WA_RATE_WINDOW}ms) sms(${SMS_ENABLED ? 'enabled' : 'disabled'}) rcs(${RCS_ENABLED ? 'enabled' : 'disabled'})`);
  return _workers;
}

/** Live worker set (null when stopped). Used by /api/health. */
export function getWorkers(): JourneyWorkers | null { return _workers; }

export async function stopWorkers(): Promise<void> {
  if (!_workers) return;
  await Promise.all([_workers.email.close(), _workers.wa.close(), _workers.sms.close(), _workers.rcs.close(), _workers.welcome.close(), _workers.gtmJourney.close()]);
  // Flush any buffered send-log rows so a graceful restart doesn't lose them.
  await SendTrackService.flushLogs().catch(() => {});
  _workers = null;
}

/** Welcome-email worker: runs the (delayed) send for a GTM-triggered welcome. */
async function processWelcome(job: Job<WelcomeJobData>): Promise<{ ok: boolean }> {
  const { unifiedId, eventName, eventId } = job.data || ({} as WelcomeJobData);
  await WelcomeEmailService.processJob({ unifiedId, eventName, eventId });
  return { ok: true };
}

/** GTM-journey worker: per-user welcome-style email for an event-triggered journey. */
async function processGtmJourney(job: Job<GtmJourneyJobData>): Promise<{ ok: boolean }> {
  // Pass the FULL payload (entryId, nodeId, itemId, …) so the continuous engine can
  // send the right node and advance the right state row.
  await GtmJourneyService.processJob((job.data || {}) as Parameters<typeof GtmJourneyService.processJob>[0]);
  return { ok: true };
}

// ── Job processors ─────────────────────────────────────────────

/**
 * Returns true if the current Dubai calendar date is past the date the job was enqueued.
 * Jobs enqueued on Jun 4 must not be processed on Jun 5+ — advance the entry without sending.
 */
function _isDayCrossed(d: JourneySendJobData): boolean {
  if (!d.enqueuedDubaiDate) return false; // legacy jobs without the field — let them through
  const dubaiNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Dubai' }));
  const todayDubai = `${dubaiNow.getFullYear()}-${String(dubaiNow.getMonth()+1).padStart(2,'0')}-${String(dubaiNow.getDate()).padStart(2,'0')}`;
  return todayDubai !== d.enqueuedDubaiDate;
}

async function processEmail(job: Job<JourneySendJobData>): Promise<void> {
  const d = job.data;
  const recipientEmail = d.email;
  if (!recipientEmail) return _logAndAdvance(d, 'action_blocked', { reason: 'no_email' }, /*sent=*/false);

  // WELCOME_EMAILS allow-list gate (validate the real user). Off-list → skip terminally
  // and advance the entry so the journey progresses (no send, no retry storm).
  if (!isEmailAllowed(d.email)) {
    console.log(`[Worker:email] NOT IN WELCOME_EMAILS — skipping send for entry=${d.entryId} → ${d.email}`);
    return _logAndAdvance(d, 'action_blocked', { reason: 'not_in_allowlist' }, /*sent=*/false);
  }

  if (_isDayCrossed(d)) {
    console.log(`[Worker:email] DAY CROSSED — job enqueued ${d.enqueuedDubaiDate}, skipping send for entry=${d.entryId} node=${d.nodeId}`);
    return _logAndAdvance(d, 'action_blocked', { reason: 'day_crossed', enqueuedDate: d.enqueuedDubaiDate }, false);
  }

  // Stale-job guard: skip send if entry already advanced past this node
  const { rows: [entryRow] } = await (db as Pool).query<EntryStateRow>(
    'SELECT current_node_id, status FROM journey_entries WHERE entry_id = $1', [d.entryId]
  );
  if (!entryRow || entryRow.current_node_id !== d.nodeId || entryRow.status !== 'active') {
    console.log(`[Worker:email] STALE JOB — entry=${d.entryId} is at node=${entryRow?.current_node_id} (expected ${d.nodeId}), skipping send`);
    return;
  }

  // Re-check unsubscribe + purchased status at send time
  const { rows: [contact] } = await (db as Pool).query<ContactStatusRow>(
    'SELECT email_unsubscribe, booking_status FROM unified_contacts WHERE id = $1', [d.customerId]
  );

  if (isYes(contact?.email_unsubscribe)) {
    console.log(`[Worker:email] UNSUBSCRIBED — skipping send for entry=${d.entryId} customer=${d.customerId}`);
    await (db as Pool).query(
      `INSERT INTO unsubscribe_log (unified_id, email, journey_id, node_id, campaign)
       VALUES ($1, $2, $3, $4, 'pre_send_check')
       ON CONFLICT DO NOTHING`,
      [d.customerId, d.email, d.journeyId, d.nodeId]
    ).catch(() => {});
    return _logAndAdvance(d, 'action_blocked', { reason: 'unsubscribed' }, false);
  }

  // Purchased exit: ON_TRIP or FUTURE_TRAVEL + gtm purchase event — skip for first action node
  if (
    d.nodeId !== d.firstActionNodeId &&
    (contact?.booking_status === 'ON_TRIP' || contact?.booking_status === 'FUTURE_TRAVEL')
  ) {
    const { rows: [gtmRow] } = await (db as Pool).query<{ "?column?": number }>(
      `SELECT 1 FROM gtm_events WHERE unified_id = $1 AND journey_id = $2 AND event_name = 'purchase' LIMIT 1`,
      [d.customerId, d.journeyId]
    );
    if (gtmRow) {
      console.log(`[Worker:email] PURCHASED — skipping send for entry=${d.entryId} customer=${d.customerId} status=${contact.booking_status}`);
      return _logAndAdvance(d, 'action_blocked', { reason: 'purchased', booking_status: contact.booking_status }, false);
    }
  }
  console.log(`[Worker:email] ── Processing job ${job.id} ──`);
  console.log(`[Worker:email]   entry=${d.entryId} customer=${d.customerId} node=${d.nodeId} journey=${d.journeyId}`);
  console.log(`[Worker:email]   to=${recipientEmail} template=${d.templateId}`);

  // Stored node email first — the SAME rendered HTML for every contact at this node,
  // so the preview is byte-identical to what's sent. First touch renders (Claude/
  // fallback) + stores; all subsequent sends read the stored HTML.
  let html: string, subject: string;
  const dayRendered = await getOrGenerateNodeEmail({
    journeyId: d.journeyId, nodeId: d.nodeId, templateId: d.templateId, contactId: d.customerId,
  } as Parameters<typeof getOrGenerateNodeEmail>[0]).catch((err: Error) => {
    console.log(`[Worker] getOrGenerateNodeEmail failed for templateId=${d.templateId}, entry=${d.entryId}: ${err.message}`);
    return null;
  });

  if (dayRendered?.html) {
    html    = dayRendered.html;
    subject = dayRendered.subject || 'Rayna Tours';
    console.log(`[Worker:email]   ${dayRendered.stored ? 'using STORED' : 'rendered+stored'} node email → subject="${subject}" html=${html.length} bytes source=${dayRendered.source}`);
  } else {
    // Fallback 1: EmailRenderer.renderForJourneyNode — needs html_template_id (linked HTML template)
    const htmlTemplateId = d.htmlTemplateId || await _resolveHtmlTemplateId(d.templateId);
    if (htmlTemplateId) {
      const rendered = await EmailRenderer.renderForJourneyNode({
        htmlTemplateId,
        unifiedId: d.customerId,
        journeyId: d.journeyId,
        nodeId: d.nodeId,
        runId: d.runId,
        extraVars: d.templateVariables || {},
      } as unknown as Parameters<typeof EmailRenderer.renderForJourneyNode>[0]);
      html    = rendered.html;
      subject = rendered.subject || 'Rayna Tours';
      console.log(`[Worker:email]   rendered via EmailRenderer.renderForJourneyNode → subject="${subject}" html=${html.length} bytes`);
    } else {
      // Fallback 2: template has HTML stored directly in content_templates.body (user-uploaded)
      const rendered = await EmailRenderer.render(d.templateId as unknown as number, d.customerId as number, d.templateVariables || {});
      if (!rendered?.html) {
        return _logAndAdvance(d, 'action_blocked', { reason: 'no_html_template' }, false);
      }
      html    = rendered.html;
      subject = rendered.subject || 'Rayna Tours';
      console.log(`[Worker:email]   rendered via EmailRenderer.render (body fallback) → subject="${subject}" html=${html.length} bytes`);
    }
  }

  // ── Per-recipient review link ──
  // Post-trip templates carry the %%REVIEW_URL%% sentinel (the node HTML is shared
  // across recipients, so the link CANNOT be baked in at render time). Swap it here,
  // per recipient, for a feedback link pre-filled with THIS contact's most recent
  // trip. The includes() guard keeps the extra booking query off every other send.
  if (html && html.includes('%%REVIEW_URL%%')) {
    const reviewUrl = await buildReviewUrl(d.customerId).catch(() => null);
    if (reviewUrl) {
      html = html.split('%%REVIEW_URL%%').join(reviewUrl);
      console.log(`[Worker:email]   injected review link for customer=${d.customerId}`);
    }
  }

  
  // ── Per-recipient product / trip name ──
  // Mirrors the continuous engine. A segment-based send has no triggering event either, so
  // ITEM_NAME is blank and the name must come from the rayna_* booking. Handled in BOTH
  // engines so a template carrying %%TRIP_NAME%% can never ship the raw sentinel depending
  // on which journey type happens to send it. The includes() guard keeps the extra query
  // off every template that doesn't use it.
  if (html && html.includes('%%TRIP_NAME%%')) {
    const { buildTripName } = await import('../../utils/tripName.js');
    const tripName = await buildTripName(d.customerId).catch(() => 'your recent booking');
    html = html.split('%%TRIP_NAME%%').join(tripName);
    console.log(`[Worker:email]   trip name for customer=${d.customerId}: "${tripName}"`);
  }

  // ── Daily offer email: per-recipient prices (mobile country → market + currency) ──
  // Only daily-offer templates start with the marker, so this is skipped for every
  // other journey. An email that can't be fully priced is never sent.
  if (isDailyOfferHtml(html)) {
    const { nodeMap } = await getJourneyGraph(d.journeyId);
    const label = nodeMap[d.nodeId]?.data?.dailyOffer;
    const personal: PersonalizedOffer = await personalizeDailyOffer({ html, subject, label, customerId: d.customerId })
      .catch((err: Error) => ({ error: `daily_offer_error: ${err.message}` }));
    if (personal.error !== undefined) {
      console.log(`[Worker:email] DAILY OFFER BLOCKED — entry=${d.entryId}: ${personal.error}`);
      return _logAndAdvance(d, 'action_blocked', { reason: personal.error }, false);
    }
    html = personal.html;
    subject = personal.subject;
    console.log(`[Worker:email]   daily offer priced → plan=${personal.market.plan} currency=${personal.market.currency}`);
  }

  // ── Per-recipient affinity ──
  // {{product_affinity_1..3}} / {{service_affinity_1..3}} = this contact's top booked
  // products / business lines. Like the review link, the shared node HTML can't carry
  // them, so fill them here per recipient; the guard keeps the lookup off other sends.
  let affinity: PlaceholderAffinity | null = null;
  if (usesAffinity(html, subject)) {
    affinity = await getAffinityVars(d.customerId) as PlaceholderAffinity;
    html    = fillAffinityVars(html, affinity);
    subject = fillAffinityVars(subject, affinity, { html: false });
  }

  // ── AI recommendation injection — additive, activates only when the journey
  //    has recommendation_type set (new REC journeys). All existing journeys
  //    have recommendation_type = NULL → this branch is skipped entirely.
  //    Wrapped in try/catch so a bad rec never blocks the send. ──
  //
  //    Also enforces REC_JOURNEY_ALLOWLIST — if set, recipients not on the list
  //    have their send SKIPPED (not just downgraded). Safety switch for test-only
  //    rollout.
  let recBlock = false, recProducts: HydratedProduct[] = [];
  try {
    const { rows: [jf] } = await (db as Pool).query<RecommendationTypeRow>(
      `SELECT recommendation_type FROM journey_flows WHERE journey_id = $1`,
      [d.journeyId]
    );
    if (jf?.recommendation_type) {
      const { injectPerUserProducts, isRecipientAllowedForRec } = await import('../RecommendationRenderer.js');
      if (!isRecipientAllowedForRec(recipientEmail)) {
        console.log(`[Worker:email]   REC ALLOWLIST BLOCKED — ${recipientEmail} not in REC_JOURNEY_ALLOWLIST for journey ${d.journeyId} (type=${jf.recommendation_type}). Skipping send + advancing entry.`);
        return _logAndAdvance(d, 'action_blocked', { reason: 'rec_allowlist_blocked', recommendation_type: jf.recommendation_type }, false);
      }

      // Rec journey templates commonly use Liquid syntax ({% for %}, {{ USER_FIRST_NAME }},
      // {% raw %}, etc.) inherited from Chathead. The FIXED-journey renderer path
      // (EmailRenderer.render) does NOT run Liquid, so these tags survive as literal text.
      // Run LiquidRenderer HERE, ONLY inside this rec-journey guard, so existing
      // FIXED journeys stay untouched.
      if (html && /\{%|\{\{\s*[A-Z_]+/.test(html)) {
        try {
          const { default: LiquidRenderer } = await import('../LiquidRenderer.js');
          const { buildLiquidVars } = await import('../../utils/placeholderResolver.js');
          const { rows: [c] } = await (db as Pool).query<LiquidContactRow>(
            `SELECT id, name, email, city FROM unified_contacts WHERE id = $1`,
            [d.customerId]
          );
          const ctx = { contact: c || { name: d.name, email: recipientEmail }, event: {}, payload: {}, affinity: affinity || undefined };
          html = await LiquidRenderer.render(html, buildLiquidVars(ctx));
          console.log(`[Worker:email]   Liquid rendered for rec journey (contact_id=${d.customerId})`);
        } catch (liqErr) {
          console.warn(`[Worker:email]   Liquid render failed (using raw html): ${(liqErr as Error).message}`);
        }
      }

      if (html && html.includes('{{#products}}')) {
        recBlock = true;
        const injected: InjectedProductsResult = await injectPerUserProducts({
          templateHtml:       html,
          unifiedId:          d.customerId,
          recommendationType: jf.recommendation_type,
          vars: {
            customer_name: d.name || '',
            ...(d.templateVariables || {}),
          },
        } as Parameters<typeof injectPerUserProducts>[0]);
        if (injected?.html) {
          html = injected.html;
          recProducts = injected.productsUsed || [];
          console.log(`[Worker:email]   AI recs injected → type=${jf.recommendation_type} products=${injected.productsUsed?.length || 0} source=${injected.source} fromCache=${injected.fromCache}`);
        }
      }
    }
  } catch (recErr) {
    console.warn(`[Worker:email]   AI rec injection failed (falling back to un-injected html): ${(recErr as Error).message}`);
    // Fall through — the product check below decides whether it can still be sent.
  }

  // ── Recommendation emails: never send without real product cards ──
  // The template has a product block but fewer than MIN_REC_PRODUCTS cards really made it
  // into the email (no cached recs, card fields already blanked by the node render, or an
  // injection error) → skip + advance, the same way the allowlist block does.
  if (recBlock) {
    const { countRenderedProducts, MIN_REC_PRODUCTS } = await import('../RecommendationRenderer.js');
    const rendered = countRenderedProducts(html, recProducts);
    if (rendered < MIN_REC_PRODUCTS) {
      console.log(`[Worker:email]   only ${rendered} product card(s) (need ${MIN_REC_PRODUCTS}) for entry=${d.entryId} — send skipped + advancing entry.`);
      return _logAndAdvance(d, 'action_blocked', { reason: 'rec_no_products', rendered }, false);
    }
  }

  // ── Inject click/open tracking ──
  const baseUrl = process.env.TRACKING_BASE_URL || process.env.BACKEND_URL || `http://localhost:${process.env.PORT || 3001}`;

  // Hard-fail in production if baseUrl is localhost — prevents shipping broken
  // tracking links to real recipients (root cause of the June 4 incident).
  if (process.env.NODE_ENV === 'production' && /localhost|127\.0\.0\.1/.test(baseUrl)) {
    const err = `[Worker:email] REFUSING to send — TRACKING_BASE_URL is localhost in production. Set TRACKING_BASE_URL env and force-recreate the container.`;
    console.error(err);
    return _logAndAdvance(d, 'action_blocked', { reason: 'localhost_base_url', baseUrl }, false);
  }

  // ── Frequency cap: max N emails / 24h per recipient (Redis INCR, no DB load) ──
  // Reserve a slot right before sending. If over the cap, skip this email and advance
  // the journey (the contact simply doesn't get this one).
  const _cap = await reserveSend({ unifiedId: d.customerId, email: recipientEmail });
  if (!_cap.allowed) {
    console.log(`[Worker:email] FREQUENCY CAPPED — entry=${d.entryId} customer=${d.customerId} count=${_cap.count}`);
    return _logAndAdvance(d, 'action_blocked', { reason: 'frequency_capped', count: _cap.count }, false);
  }

  // Batched logging (opt-in): reserve an id without inserting; the row is buffered
  // after send and flushed in bulk. Default path keeps the one-insert-per-send behavior.
  const _batchLog = process.env.JOURNEY_LOG_BATCH === 'true';
  const logId = _batchLog
    ? await SendTrackService.reserveLogId()
    : await SendTrackService.logSend({
        unifiedId: d.customerId,
        email: recipientEmail || d.email || 'unknown',
        subject,
        templateLabel: d.nodeId || 'journey',
        dayNumber: 0,
        source: 'journey',
        journeyId: d.journeyId || null,
        nodeId: d.nodeId || null,
      } as Parameters<typeof SendTrackService.logSend>[0]);

  const campaignSlug = `j${d.journeyId}_${(d.nodeId || '').replace(/[^a-zA-Z0-9]+/g, '_')}`;
  let trackedHtml = injectClickTracking(html, {
    logId,
    baseUrl,
    campaign: campaignSlug,
    content: `journey_${d.journeyId}`,
    source: 'email',
    medium: 'journey',
    unifiedId: d.customerId,
    journeyId: d.journeyId,
    nodeId: d.nodeId,
  });
  trackedHtml = injectOpenPixel(trackedHtml, logId, baseUrl);

  // Send via the journey's chosen transport: 'default' → AWS Email API, 'giveaway' → giveaway SMTP.
  if (EMAIL_RATE_AT_SEND) await emailSendGate();
  const sendResult = await sendJourneyEmail({
    emailCredential: d.emailCredential || 'default',
    to: recipientEmail,
    subject,
    html: trackedHtml,
    unifiedId: d.customerId,
  });

  // Update send log status
  if (sendResult.success) {
    console.log(`[Worker:email]   ✓ SENT to=${recipientEmail} provider=${sendResult.provider} externalId=${sendResult.externalId} duration=${sendResult.durationMs}ms`);
  } else {
    console.log(`[Worker:email]   ✗ FAILED to=${recipientEmail} error=${sendResult.error} duration=${sendResult.durationMs}ms`);
  }
  if (_batchLog) {
    // Buffer the FINAL row (one bulk insert for many sends) — skips the separate
    // 'queued' INSERT + status UPDATE entirely.
    SendTrackService.bufferLog({
      id: logId,
      unifiedId: d.customerId,
      email: recipientEmail || d.email || 'unknown',
      subject,
      templateLabel: d.nodeId || 'journey',
      dayNumber: 0,
      source: 'journey',
      journeyId: d.journeyId || null,
      nodeId: d.nodeId || null,
      status: sendResult.success ? 'sent' : 'failed',
      externalId: sendResult.success ? (sendResult.externalId || null) : null,
      provider: sendResult.provider || null,
      durationMs: sendResult.durationMs || null,
      error: sendResult.success ? null : (sendResult.error || 'send_failed'),
      sentAt: new Date(),
    });
  } else if (sendResult.success) {
    SendTrackService.markSent(logId, { externalId: sendResult.externalId || null, provider: sendResult.provider || null } as Parameters<typeof SendTrackService.markSent>[1]).catch(() => {});
  } else {
    SendTrackService.markFailed(logId, { error: sendResult.error || 'send_failed' } as Parameters<typeof SendTrackService.markFailed>[1]).catch(() => {});
  }

  if (!sendResult.success) {
    // The send didn't go out — release the reserved frequency-cap slot so this
    // failed attempt doesn't count against the recipient's 24h limit.
    releaseSend({ unifiedId: d.customerId, email: recipientEmail });
    // Log the failure but do NOT advance the entry — let BullMQ retry.
    // Only advance after all retries are exhausted (handled by the failed event below).
    await (db as Pool).query(
      `INSERT INTO journey_events (entry_id, node_id, event_type, channel, details)
       VALUES ($1, $2, 'action_failed', $3, $4)`,
      [d.entryId, d.nodeId, 'email', JSON.stringify({
        templateId: d.templateId, track: d.track,
        sendResult: { success: false, error: sendResult.error, provider: sendResult.provider },
        attempt: job.attemptsMade + 1,
        willRetry: (job.attemptsMade + 1) < (job.opts?.attempts || 3),
      })]
    );
    console.error(`[Worker:email] FAILED entry=${d.entryId} attempt=${job.attemptsMade + 1}: ${sendResult.error}`);
    throw new Error(`email send failed: ${sendResult.error || 'unknown'}`);
  }

  await _logAndAdvance(d, 'action_sent', {
    templateId: d.templateId,
    channel: 'email',
    track: d.track,
    sendResult: { success: true, provider: sendResult.provider, externalId: sendResult.externalId },
  }, true);
}

async function processWA(job: Job<JourneySendJobData>): Promise<void> {
  const d = job.data;
  if (!d.phone) return _logAndAdvance(d, 'action_blocked', { reason: 'no_phone' }, false);

  // Single send: same stale-job guard as email — a job for an entry that already moved past
  // this node (duplicate job, earlier attempt) must not message the contact again.
  if (d.waChannelId && d.waTemplateId && isSingleSend(d.waSendMode)) {
    const { rows: [entryRow] } = await (db as Pool).query<EntryStateRow>(
      'SELECT current_node_id, status FROM journey_entries WHERE entry_id = $1', [d.entryId]
    );
    if (!entryRow || entryRow.current_node_id !== d.nodeId || entryRow.status !== 'active') {
      console.log(`[Worker:wa] STALE JOB — entry=${d.entryId} is at node=${entryRow?.current_node_id} (expected ${d.nodeId}), skipping single send`);
      return;
    }
  }

  if (_isDayCrossed(d)) {
    console.log(`[Worker:wa] DAY CROSSED — job enqueued ${d.enqueuedDubaiDate}, skipping send for entry=${d.entryId} node=${d.nodeId}`);
    return _logAndAdvance(d, 'action_blocked', { reason: 'day_crossed', enqueuedDate: d.enqueuedDubaiDate }, false);
  }

  const { rows: [contactWA] } = await (db as Pool).query<WaUnsubscribeRow>(
    'SELECT wa_unsubscribe FROM unified_contacts WHERE id = $1', [d.customerId]
  );
  if (isYes(contactWA?.wa_unsubscribe)) {
    console.log(`[Worker:wa] WA_UNSUBSCRIBED — skipping for entry=${d.entryId} customer=${d.customerId}`);
    return _logAndAdvance(d, 'action_blocked', { reason: 'unsubscribed' }, false);
  }

  // Send type 'single' (WA_JOURNEY_SINGLE_SEND): one ChatHead single-send call for this contact
  // instead of a one-row broadcast. Planned before the frequency cap, like the carousel plan,
  // so a retry or a block never holds a cap slot.
  const _single = !!(d.waChannelId && d.waTemplateId) && isSingleSend(d.waSendMode);
  const _singlePlan: WaSinglePlan | null = _single
    ? await planWaSingle({ templateId: d.waTemplateId as string, channelId: d.waChannelId })
    : null;
  if (_singlePlan?.kind === 'retry') throw new Error(`whatsapp template lookup failed: ${_singlePlan.error}`);
  if (_singlePlan?.kind === 'blocked') {
    const { kind: _k, ...why } = _singlePlan;
    console.log(`[Worker:wa] SINGLE SEND BLOCKED entry=${d.entryId} template=${d.waTemplateId}: ${JSON.stringify(why)}`);
    return _logAndAdvance(d, 'action_blocked', { ...why, templateId: d.waTemplateId }, false);
  }

  // Standard vs carousel .data — from ChatHead's templates/get (WA_JOURNEY_CAROUSEL). Decided
  // before the frequency cap so a retry or a block never holds a cap slot. A single send has
  // no .data file, so it skips this.
  const _waPlan: WaSendPlan = d.waChannelId && d.waTemplateId && !_single
    ? await planWaSend({ templateId: d.waTemplateId, savedFormat: d.waTemplateFormat, cards: d.waCards })
    : { kind: 'standard' };
  if (_waPlan.kind === 'retry') {
    // Throw → BullMQ retries with backoff; nothing was sent and no cap slot is held.
    throw new Error(`whatsapp template lookup failed: ${_waPlan.error}`);
  }
  if (_waPlan.kind === 'blocked') {
    const { kind: _k, ...why } = _waPlan;
    console.log(`[Worker:wa] CAROUSEL BLOCKED entry=${d.entryId} template=${d.waTemplateId}: ${JSON.stringify(why)}`);
    return _logAndAdvance(d, 'action_blocked', { ...why, templateId: d.waTemplateId }, false);
  }
  const _waCarousel = _waPlan.kind === 'carousel' ? _waPlan.carousel : null;

  // WhatsApp frequency cap — same rule as email (default 3 / 24h per recipient).
  const _waCap = await reserveWaSend({ unifiedId: d.customerId, email: d.email, phone: d.phone });
  if (!_waCap.allowed) {
    console.log(`[Worker:wa] FREQUENCY CAPPED (count=${_waCap.count}) — skipping for entry=${d.entryId} customer=${d.customerId}`);
    return _logAndAdvance(d, 'action_blocked', { reason: 'frequency_capped', count: _waCap.count }, false);
  }

  let approvalBlocked = false;
  let sendResult: ChannelSendResult;
  try {
    if (_singlePlan?.kind === 'single') {
      // ── ChatHead single send ── template_vars[] in the template's own order, resolved by name
      // from the same values a .data row would carry; a url_dynamic button gets its path.
      const affinity = _singlePlan.varNames.length ? await getAffinityVars(d.customerId) as PlaceholderAffinity : null;
      const vars = withWaUtm(buildWaVars({ contact: { id: d.customerId, name: d.name, email: d.email, mobile: d.phone }, payload: d.templateVariables || {}, affinity }),
                             { journeyId: d.journeyId, nodeId: d.nodeId, unifiedId: d.customerId });
      const params = singleSendParams(_singlePlan, vars as Record<string, unknown>);
      if (params.missing) {
        // Nothing to retry — the values aren't there. Logged as blocked, not failed.
        approvalBlocked = true;
        sendResult = { success: false, error: `missing_template_vars:${params.missing.join(',')}`, blocked: true };
      } else {
        const r = await ChatHeadV1Service.sendSingle({
          number: _singlePlan.number, phone: d.phone, templateCode: _singlePlan.templateCode,
          templateVars: params.templateVars, buttonVars: params.buttonVars,
        });
        sendResult = { success: r.ok, provider: 'chathead-single', externalId: r.wamid ?? null, error: r.ok ? null : r.error };
      }
    } else if (d.waChannelId && d.waTemplateId) {
      // ── ChatHead send ── the node carries a ChatHead channel + template. We fire a
      // single-recipient broadcast so each entry stays an independent, retriable unit
      // (matches the email per-message model). Targets unified_contacts.mobile (d.phone).
      // NOTE: at very high volume this is the per-message path; the batched collector
      // (one broadcast per due-cohort chunk) is the throughput-optimized variant.
      // 'without_values' (fixed journeys only) → the record carries id/d/name/img alone and
      // the template renders its own approved copy, so the affinity lookup and the resolver
      // are both skipped. Any other value, including the null every existing node carries,
      // keeps the full resolved variable set.
      const bareData = _waCarousel ? _waCarousel.vars.length === 0 : d.waDataMode === 'without_values';
      const affinity = bareData ? null : await getAffinityVars(d.customerId) as PlaceholderAffinity;
      const r = await ChatHeadV1Service.sendBroadcast({
        contacts:     [{ phone: d.phone, name: d.name || '',
                         vars: bareData ? {} : withWaUtm(buildWaVars({ contact: { id: d.customerId, name: d.name, email: d.email, mobile: d.phone }, payload: d.templateVariables || {}, affinity }),
                                                         { journeyId: d.journeyId, nodeId: d.nodeId, unifiedId: d.customerId }) }],
        channelId:    parseInt(d.waChannelId),
        channelName:  d.waChannelName || null,
        templateId:   parseInt(d.waTemplateId),
        templateName: d.waTemplateName || null,
        name:         `journey ${d.journeyId} ${d.nodeId} ${d.phone}`,
        sendTime:     new Date(Date.now() + 60 * 1000),
        carousel:     _waCarousel,
      } as Parameters<typeof ChatHeadV1Service.sendBroadcast>[0]);
      sendResult = {
        success:    !!r.success,
        provider:   'chathead',
        externalId: r.broadcast?.chatheadBroadcastId != null ? String(r.broadcast.chatheadBroadcastId) : null,
        error:      r.success ? null : (r.error || r.broadcast?.status || 'chathead send failed'),
      };
    } else {
      // ── Fallback: Gupshup (per-message API; simulated when unconfigured) ──
      await GupshupService.assertApproved(parseInt(d.templateId));
      const firstName = d.name ? d.name.split(' ')[0] : 'there';
      sendResult = await GupshupService.sendWhatsApp({
        to: d.phone,
        templateId: parseInt(d.templateId),
        params: [firstName],
      } as Parameters<typeof GupshupService.sendWhatsApp>[0]);
    }
  } catch (err) {
    approvalBlocked = /not approved/i.test((err as Error).message);
    sendResult = { success: false, error: (err as Error).message, blocked: approvalBlocked };
  }
  if (!sendResult?.success) releaseWaSend({ unifiedId: d.customerId, email: d.email, phone: d.phone }); // failed send doesn't consume a slot

  // Per-message WhatsApp send log (journey-attributed). Isolated try/catch — a logging
  // failure must never fail the send or the entry advance. Each row is independent.
  try {
    const waStatus = sendResult.success ? 'sent' : (approvalBlocked ? 'blocked' : 'failed');
    await (db as Pool).query(
      `INSERT INTO whatsapp_send_log
         (unified_id, phone, contact_name, template_id, journey_id, node_id,
          external_id, status, source, error, sent_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'journey',$9, CASE WHEN $8 = 'sent' THEN NOW() ELSE NULL END)`,
      [
        d.customerId || null, d.phone, d.name || null,
        d.templateId ? parseInt(d.templateId) : null,
        d.journeyId ? parseInt(d.journeyId) : null, d.nodeId,
        sendResult.externalId || null,
        waStatus,
        sendResult.success ? null : String(sendResult.error || '').slice(0, 500),
      ]
    );
  } catch (logErr) {
    console.warn(`[Worker:wa] whatsapp_send_log write failed entry=${d.entryId}: ${(logErr as Error).message}`);
  }

  await _logAndAdvance(d,
    approvalBlocked ? 'action_blocked' : (sendResult.success ? 'action_sent' : 'action_failed'),
    {
      templateId: d.templateId, channel: 'whatsapp', track: d.track,
      sendResult: { success: sendResult.success, provider: sendResult.provider, simulated: sendResult.simulated, externalId: sendResult.externalId, error: sendResult.error },
    },
    sendResult.success
  );

  // A failed single send is not retried: the entry has already advanced, and a timeout can
  // still have delivered — a retry risks a second message. The failure is in whatsapp_send_log.
  if (!sendResult.success && !sendResult.simulated && !approvalBlocked && !_single) {
    throw new Error(`gupshup wa send failed: ${sendResult.error || 'unknown'}`);
  }
}

async function processSMS(job: Job<JourneySendJobData>): Promise<void> {
  const d = job.data;
  if (!d.phone) return _logAndAdvance(d, 'action_blocked', { reason: 'no_phone' }, false);

  if (_isDayCrossed(d)) {
    console.log(`[Worker:sms] DAY CROSSED — job enqueued ${d.enqueuedDubaiDate}, skipping send for entry=${d.entryId} node=${d.nodeId}`);
    return _logAndAdvance(d, 'action_blocked', { reason: 'day_crossed', enqueuedDate: d.enqueuedDubaiDate }, false);
  }

  const { rows: [contactSMS] } = await (db as Pool).query<EmailUnsubscribeRow>(
    'SELECT email_unsubscribe FROM unified_contacts WHERE id = $1', [d.customerId]
  );
  if (isYes(contactSMS?.email_unsubscribe)) {
    console.log(`[Worker:sms] UNSUBSCRIBED — skipping for entry=${d.entryId} customer=${d.customerId}`);
    return _logAndAdvance(d, 'action_blocked', { reason: 'unsubscribed' }, false);
  }

  let approvalBlocked = false;
  let sendResult: ChannelSendResult;
  try {
    await GupshupService.assertApproved(parseInt(d.templateId));
    const { rows: [tpl] } = await (db as Pool).query<TemplateBodyRow>('SELECT body FROM content_templates WHERE id = $1', [parseInt(d.templateId)]);
    const firstName = d.name ? d.name.split(' ')[0] : 'there';
    const messageBody = (tpl?.body || '').replace(/\{\{first_name\}\}/g, firstName);
    sendResult = await GupshupService.sendSMS({
      to: d.phone, templateId: parseInt(d.templateId), messageBody,
    });
  } catch (err) {
    approvalBlocked = /not approved/i.test((err as Error).message);
    sendResult = { success: false, error: (err as Error).message, blocked: approvalBlocked };
  }

  await _logAndAdvance(d,
    approvalBlocked ? 'action_blocked' : (sendResult.success ? 'action_sent' : 'action_failed'),
    { templateId: d.templateId, channel: 'sms', track: d.track,
      sendResult: { success: sendResult.success, simulated: sendResult.simulated, error: sendResult.error } },
    sendResult.success
  );

  if (!sendResult.success && !sendResult.simulated && !approvalBlocked) {
    throw new Error(`gupshup sms send failed: ${sendResult.error || 'unknown'}`);
  }
}

async function processSMSDisabled(job: Job<JourneySendJobData>): Promise<void> {
  await _logAndAdvance(job.data, 'action_blocked', { reason: 'sms_channel_disabled' }, false);
}

// ── RCS (Gupshup RBM) — fixed-engine per-message send (mirrors processSMS) ──
// The node carries an RCS templateCode (not a numeric content_templates id). We fire
// one RCS message per entry via GupshupService.sendRCS, targeting unified_contacts.mobile
// (d.phone), with per-recipient customParams resolved from placeholderResolver. Each
// entry stays an independent, retriable unit. Also writes sms_send_log (provider
// gupshup-rcs) for observability, mirroring the WhatsApp per-message log.
async function processRCS(job: Job<JourneySendJobData>): Promise<void> {
  const d = job.data;
  if (!d.phone) return _logAndAdvance(d, 'action_blocked', { reason: 'no_phone' }, false);

  if (_isDayCrossed(d)) {
    return _logAndAdvance(d, 'action_blocked', { reason: 'day_crossed', enqueuedDate: d.enqueuedDubaiDate }, false);
  }

  const { rows: [contact] } = await (db as Pool).query<RcsUnsubscribeRow>(
    'SELECT wa_unsubscribe, email_unsubscribe FROM unified_contacts WHERE id = $1', [d.customerId]
  );
  if (isYes(contact?.wa_unsubscribe)) {
    return _logAndAdvance(d, 'action_blocked', { reason: 'unsubscribed' }, false);
  }

  const templateCode = d.rcsTemplateCode || d.templateId;
  if (!templateCode) return _logAndAdvance(d, 'action_blocked', { reason: 'missing_rcs_template' }, false);

  // RCS uses a SMALL curated key set (Gupshup caps the message payload length) — never '*'.
  const customParams = d.rcsCustomParams
    || buildWaVars({ contact: { id: d.customerId, name: d.name, email: d.email, mobile: d.phone }, payload: d.templateVariables || {} }, RCS_DATA_KEYS);

  let sendResult: ChannelSendResult;
  try {
    sendResult = await GupshupService.sendRCS({
      to: d.phone, templateCode, customParams: Object.keys(customParams || {}).length ? customParams : null,
    } as Parameters<typeof GupshupService.sendRCS>[0]);
  } catch (err) {
    sendResult = { success: false, error: (err as Error).message };
  }

  const ok = !!sendResult?.success;
  // Independent per-message log — a logging failure must never fail the send.
  try {
    const status = sendResult?.simulated ? 'simulated' : (ok ? 'sent' : 'failed');
    await (db as Pool).query(
      `INSERT INTO sms_send_log
         (unified_id, phone, contact_name, template_id, journey_id, node_id, provider, external_id,
          status, source, error, message_body, sent_at)
       VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8,'journey',$9,$10,
               CASE WHEN $8 IN ('sent','simulated') THEN NOW() ELSE NULL END)`,
      [d.customerId || null, d.phone, d.name || null, d.journeyId || null, d.nodeId || null,
       sendResult?.provider || 'gupshup-rcs', sendResult?.externalId || null, status,
       ok ? null : String(sendResult?.error || 'send failed').slice(0, 500),
       `RCS templateCode=${templateCode}`]
    );
  } catch (logErr) { console.warn('[Worker:rcs] log write failed:', (logErr as Error).message); }

  await _logAndAdvance(d,
    ok ? 'action_sent' : 'action_failed',
    { templateCode, channel: 'rcs', track: d.track,
      sendResult: { success: ok, simulated: sendResult?.simulated, error: sendResult?.error } },
    ok
  );

  if (!ok && !sendResult?.simulated) {
    throw new Error(`gupshup rcs send failed: ${sendResult?.error || 'unknown'}`);
  }
}

async function processRCSDisabled(job: Job<JourneySendJobData>): Promise<void> {
  await _logAndAdvance(job.data, 'action_blocked', { reason: 'rcs_channel_disabled' }, false);
}

// ── helpers ───────────────────────────────────────────────────

async function _resolveHtmlTemplateId(contentTemplateId: string): Promise<number | null> {
  if (!contentTemplateId) return null;
  const { rows: [r] } = await (db as Pool).query<HtmlTemplateIdRow>(
    'SELECT html_template_id FROM content_templates WHERE id = $1',
    [parseInt(contentTemplateId)]
  );
  return r?.html_template_id || null;
}

/**
 * After the worker finishes its send (success or terminal failure),
 *  - insert a journey_events row
 *  - advance the journey_entry to the next track-matched edge (or complete it)
 */
async function _logAndAdvance(d: JourneySendJobData, eventType: string, details: Record<string, unknown>, _sendSucceeded: boolean): Promise<void> {
  await (db as Pool).query(
    `INSERT INTO journey_events (entry_id, node_id, event_type, channel, details)
     VALUES ($1, $2, $3, $4, $5)`,
    [d.entryId, d.nodeId, eventType, d.channel, JSON.stringify(details || {})]
  );

  const { edges, nodeMap } = await _resolveGraph(d);
  const entryTrack = d.track || 'all';
  const matchesTrack = (nodeId: string): boolean => {
    const n = nodeMap[nodeId];
    if (!n) return false;
    const t = n?.data?.track || 'all';
    return t === 'all' || t === entryTrack;
  };

  const outEdges = edges.filter((e: JourneyEdge) => e.source === d.nodeId);
  const trackEdges = outEdges.filter((e: JourneyEdge) => matchesTrack(e.target));
  const chosen = trackEdges[0] || outEdges[0];

  if (chosen) {
    const nextNode = nodeMap[chosen.target];
    const nextFireAt = (JourneyService as NextFireAtCalculator).calculateNextFireAt(nextNode, new Date(), d.testIntervalMin || null);
    // Guard: only advance if entry is still at this node (stale job protection).
    const { rowCount } = await (db as Pool).query(
      `UPDATE journey_entries
       SET current_node_id = $1, bullmq_job_id = NULL,
           last_run_id = NULL, last_enqueued_at = NULL,
           next_fire_at = $3
       WHERE entry_id = $2 AND current_node_id = $4`,
      [chosen.target, d.entryId, nextFireAt, d.nodeId]
    );
    if (rowCount === 0) {
      console.log(`[Worker] Stale job skipped advance for entry=${d.entryId} node=${d.nodeId} (already advanced)`);
    } else {
      // Trigger processJourney so next action node fires immediately without waiting for cron
      _scheduleProcess(d.journeyId, nextNode?.type);
    }
  } else {
    const { rowCount } = await (db as Pool).query(
      `UPDATE journey_entries SET status = 'completed', completed_at = NOW(), bullmq_job_id = NULL
       WHERE entry_id = $1 AND current_node_id = $2`,
      [d.entryId, d.nodeId]
    );
    if ((rowCount as number) > 0) await _checkJourneyCompletion(d.journeyId);
  }
}

async function _checkJourneyCompletion(journeyId: string): Promise<void> {
  try {
    // Cheap existence check — short-circuits at the FIRST active row instead of
    // counting all (potentially millions of) entries. During an active send this
    // returns instantly, so the per-send completion check costs ~nothing. The old
    // COUNT(*) over 1.3M rows ran on every send completion and, under concurrent
    // sends, caused LWLock:BufferMapping thrash that stalled the whole DB.
    const { rows: [r] } = await (db as Pool).query<HasActiveRow>(
      `SELECT EXISTS(SELECT 1 FROM journey_entries WHERE journey_id = $1 AND status = 'active') AS has_active`,
      [journeyId]
    );
    if (r.has_active) return;

    const { rows: [total] } = await (db as Pool).query<HasAnyRow>(
      `SELECT EXISTS(SELECT 1 FROM journey_entries WHERE journey_id = $1) AS has_any`,
      [journeyId]
    );
    if (!total.has_any) return;

    const { rowCount } = await (db as Pool).query(
      `UPDATE journey_flows SET status = 'completed', updated_at = NOW()
       WHERE journey_id = $1 AND status = 'active'`,
      [journeyId]
    );
    if ((rowCount as number) > 0) {
      console.log(`[Worker] Journey ${journeyId} auto-completed — all entries done.`);
    }
  } catch (err) {
    console.error(`[Worker] Journey completion check failed for ${journeyId}: ${(err as Error).message}`);
  }
}

export default { startWorkers, stopWorkers };
