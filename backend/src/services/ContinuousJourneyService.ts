import db from '../config/database.js';
import { enqueueGtmJourney } from './queue/index.js';
import GtmJourneyService from './GtmJourneyService.js';
import ChatHeadV1Service from './ChatHeadV1Service.js';
import { isSingleSend, planWaSend, planWaSingle, singleSendParams } from './waSendPlan.js';
import type { WaSendPlan } from './waSendPlan.js';
import { buildWaVars, withWaUtm, missingItemFields, isItemBased } from '../utils/placeholderResolver.js';
import { getAffinityVarsMany } from './affinityVars.js';
import SkipLogService from './SkipLogService.js';
import { reserveWaSend, releaseWaSend } from '../utils/emailFrequencyCap.js';
import type { JourneyNode, JourneyEdge } from '../types/queueJobs.js';
import type { PlaceholderEvent } from '../types/utilsPlaceholder.js';
import type { ContinuousEnterInput, ContinuousEnterSegmentInput, ContinuousDueRow, ContinuousWaNode, ContinuousWaGroup, ContinuousContactRow, ContinuousWaRecipient } from '../types/services_B_continuous.js';

/**
 * CONTINUOUS journey engine — the "conveyor belt".
 *
 * Per-user state lives in gtm_journey_entries (one row per journey×user×item). Users
 * enter anytime (real-time onEvent or the start fan-out or the status scan); a 1-min
 * cron (processDue) fires each row's current node when next_fire_at is due; after a
 * successful send the worker calls advance() to move the row to the next node (after
 * any wait) or complete it. The journey itself never completes — only rows do.
 *
 * Reuses GtmJourneyService._nextStep / _waitMs (flow walk + wait durations) and the
 * gtm-journey BullMQ worker (render + send). Exit conditions (unsubscribe + per-item
 * purchase) are re-checked at every node.
 */
class ContinuousJourneyService {
  static get _batch() { return parseInt(process.env.CONTINUOUS_BATCH || '500'); }

  /**
   * ENTRY — put a (journey, user, item) onto the belt. Idempotent: the UNIQUE
   * (journey,user,item) constraint + ON CONFLICT means re-entry/duplicate events are
   * no-ops. Returns the new entry id, or null if it already existed.
   */
  static async enter({ journeyId, unifiedId, itemId = '_noitem', eventId = null, serviceType = null, firstNodeId, entryDelayMs = 0 }: ContinuousEnterInput) {
    if (!journeyId || !unifiedId || !firstNodeId) return null;
    const fireAt = new Date(Date.now() + Math.max(0, entryDelayMs));
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO gtm_journey_entries
         (journey_id, unified_id, item_id, current_node_id, status, service_type, entered_at, next_fire_at, last_event_id)
       VALUES ($1, $2, $3, $4, 'active', $5, NOW(), $6, $7)
       ON CONFLICT (journey_id, unified_id, item_id) DO NOTHING
       RETURNING id`,
      [journeyId, unifiedId, String(itemId), firstNodeId, serviceType, fireAt, eventId]
    );
    return rows[0]?.id || null;
  }

  /**
   * BROADCAST ENTRY — put the journey's WHOLE SEGMENT onto the belt in one statement.
   *
   * This is `enter()`'s one-to-many twin, used when enrollment_mode='segment_broadcast'.
   * The segment is the audience, not a gate: whoever triggered the event is irrelevant and
   * need not be a member.
   *
   * `itemId` is the EVENT id, shared by the whole cohort, so the UNIQUE
   * (journey, user, item) constraint makes a redelivery of the same event a no-op while a
   * NEW event boards everyone again — which is what "re-send on every qualifying event" means.
   *
   * Set-based on purpose: _isSegmentMember costs one round-trip per contact, fine for a
   * single-person event but thousands of queries for a large segment. One INSERT…SELECT is
   * a single statement at any size and keeps the ON CONFLICT guarantee.
   *
   * Returns the number of contacts actually boarded (0 when the cooldown blocks it, the
   * journey has no segment, or everyone was already on this cohort).
   */
  static async enterSegment({ journey, firstNodeId, itemId, eventId = null, entryDelayMs = 0 }: ContinuousEnterSegmentInput): Promise<number> {
    if (!journey?.journey_id || !firstNodeId) return 0;
    const jid = journey.journey_id;

    // COOLDOWN, claimed atomically: the UPDATE only matches when the window has passed, so
    // two events arriving together can never both fan out. 0 disables it.
    const cooldown = Number.isFinite(Number(journey.broadcast_cooldown_min)) ? Number(journey.broadcast_cooldown_min) : 60;
    const { rowCount } = await db.query(
      `UPDATE journey_flows SET last_broadcast_at = NOW()
        WHERE journey_id = $1
          AND (last_broadcast_at IS NULL OR last_broadcast_at <= NOW() - ($2 || ' minutes')::interval)`,
      [jid, String(Math.max(0, cooldown))]
    );
    if (!rowCount) {
      console.log(`[Broadcast ${jid}] skipped — inside the ${cooldown}-minute cooldown`);
      return 0;
    }

    // Same segment SQL the fixed engine's fan-out uses, so membership means the same thing
    // everywhere. No segment → null → nobody is mailed (the J193 guard).
    const { default: JourneyService } = await import('./JourneyService.js');
    const segRows = await JourneyService._journeySegmentRows(journey).catch(() => null);
    if (!segRows) {
      console.warn(`[Broadcast ${jid}] no segment — nobody enrolled`);
      return 0;
    }

    const { sql, params } = segRows;
    const n = params.length;
    const fireAt = new Date(Date.now() + Math.max(0, entryDelayMs));
    const { rows } = await db.query<{ unified_id: number }>(
      `INSERT INTO gtm_journey_entries
         (journey_id, unified_id, item_id, current_node_id, status, entered_at, next_fire_at, last_event_id)
       SELECT $${n + 1}, m.id, $${n + 2}, $${n + 3}, 'active', NOW(), $${n + 4}, $${n + 5}
         FROM (${sql}) m
       ON CONFLICT (journey_id, unified_id, item_id) DO NOTHING
       RETURNING unified_id`,
      [...params, jid, String(itemId), firstNodeId, fireAt, eventId ?? null]
    );
    console.log(`[Broadcast ${jid}] enrolled ${rows.length} contact(s) @ ${firstNodeId} (cohort ${itemId})`);
    return rows.length;
  }

  /**
   * PROGRESSION CRON (every 1 min). Fire all due rows of active continuous journeys:
   * re-check exit, then enqueue the current node's send job. Advancing happens in the
   * worker after a successful send (so failures retry without skipping a node).
   */
  static async processDue() {
    // ATOMIC CLAIM: stamp last_enqueued_at on due rows in a single UPDATE…RETURNING.
    // The inner FOR UPDATE SKIP LOCKED + atomic stamp means two overlapping cron ticks
    // (or two backend instances) can NEVER claim the same row → no double-send.
    // A row is reclaimable only once advance() clears last_enqueued_at (next node due),
    // or after 10 min with no advance (failed send → retry).
    const { rows } = await db.query<ContinuousDueRow>(
      `UPDATE gtm_journey_entries e
       SET last_enqueued_at = NOW(), updated_at = NOW()
       WHERE e.id IN (
         SELECT e2.id FROM gtm_journey_entries e2
         JOIN journey_flows j2 ON j2.journey_id = e2.journey_id
         WHERE e2.status = 'active'
           AND (e2.next_fire_at IS NULL OR e2.next_fire_at <= NOW())
           AND (e2.last_enqueued_at IS NULL OR e2.last_enqueued_at <= NOW() - INTERVAL '10 minutes')
           AND j2.status = 'active' AND j2.journey_type = 'gtm'
         ORDER BY e2.next_fire_at NULLS FIRST
         LIMIT $1
         FOR UPDATE OF e2 SKIP LOCKED
       )
       RETURNING e.id, e.journey_id, e.unified_id, e.item_id, e.current_node_id, e.last_event_id`,
      [this._batch]
    );
    if (!rows.length) return { due: 0, enqueued: 0, exited: 0, waBroadcasts: 0, waSent: 0 };

    // ── Split the claimed rows by channel of their CURRENT node ──────────────
    // WhatsApp action nodes are BATCHED: all due recipients of the same (journey,
    // node, ChatHead channel, template) go into ONE .data-file broadcast — not one
    // broadcast per recipient. Everything else (email, etc.) keeps the per-entry
    // BullMQ worker path (each email is rendered per user).
    const journeyIds = [...new Set(rows.map(r => r.journey_id))];
    const { rows: flows } = await db.query<{ journey_id: number; nodes: ContinuousWaNode[] | null }>(
      'SELECT journey_id, nodes FROM journey_flows WHERE journey_id = ANY($1::int[])', [journeyIds]
    );
    const nodeMapOf: Record<string, Record<string, ContinuousWaNode>> = {};
    for (const f of flows) nodeMapOf[f.journey_id] = Object.fromEntries((f.nodes || []).map(n => [n.id, n]));

    const waGroups = new Map<string, ContinuousWaGroup>(); // journeyId|nodeId|waCh|waTpl → { node, waCh, waTpl, entries[] }
    const others: ContinuousDueRow[] = [];
    for (const e of rows) {
      const node = nodeMapOf[e.journey_id]?.[e.current_node_id];
      if (node?.type === 'action' && String(node.data?.channel || '').toLowerCase() === 'whatsapp') {
        const waCh = node.data?.waChannelId, waTpl = node.data?.waTemplateId;
        const key = `${e.journey_id}|${e.current_node_id}|${waCh}|${waTpl}`;
        if (!waGroups.has(key)) waGroups.set(key, { node, waCh, waTpl, entries: [] });
        waGroups.get(key)!.entries.push(e);
      } else {
        others.push(e);
      }
    }

    // Non-WhatsApp: exit-check + enqueue per entry (unchanged behaviour).
    let enqueued = 0, exited = 0;
    for (const e of others) {
      const exit = await this._exitReason(e.unified_id, e.item_id, e.id);
      if (exit) {
        await db.query(`UPDATE gtm_journey_entries SET status='exited', exit_reason=$2, next_fire_at=NULL, updated_at=NOW() WHERE id=$1`, [e.id, exit]);
        exited++; continue;
      }
      await enqueueGtmJourney({
        entryId: e.id, journeyId: e.journey_id, unifiedId: e.unified_id,
        eventId: e.last_event_id, nodeId: e.current_node_id, itemId: e.item_id,
      }, 0);
      enqueued++;
    }

    // WhatsApp: ONE broadcast per group (all recipients in a single .data file).
    let waBroadcasts = 0, waSent = 0;
    for (const grp of waGroups.values()) {
      const r = await this._sendWhatsAppGroup(grp);
      waBroadcasts += r.broadcasts; waSent += r.sent; exited += r.exited;
    }

    if (enqueued || exited || waSent) console.log(`[Continuous] processDue: due=${rows.length} enqueued=${enqueued} waSent=${waSent} (${waBroadcasts} broadcast${waBroadcasts === 1 ? '' : 's'}) exited=${exited}`);
    return { due: rows.length, enqueued, exited, waBroadcasts, waSent };
  }

  /**
   * Send ONE ChatHead broadcast for a group of due entries all sitting on the SAME
   * WhatsApp node (same channel + template) — the whole group goes into a single
   * .data file, then each entry is logged (whatsapp_send_log, source=gtm_journey)
   * and advanced. This is the continuous-engine analogue of the fixed engine's
   * _sendWhatsAppBatch; it's what stops the "one broadcast per recipient" storm.
   */
  static async _sendWhatsAppGroup({ node, waCh, waTpl, entries }: ContinuousWaGroup) {
    const journeyId = entries[0]!.journey_id, nodeId = node.id;
    let exited = 0;
    const logEvent = (entryId: number | string, type: string, details?: Record<string, unknown>) => db.query(
      `INSERT INTO journey_events (entry_id, node_id, event_type, channel, details) VALUES ($1,$2,$3,'whatsapp',$4)`,
      [entryId, nodeId, type, JSON.stringify(details || {})]
    ).catch(() => {});

    // Batch-fetch contacts once; then exit-check + opt-out + validity per entry.
    const uids = [...new Set(entries.map(e => e.unified_id))];
    const { rows: cs } = await db.query<ContinuousContactRow>(
      'SELECT id, name, email, mobile, wa_unsubscribe FROM unified_contacts WHERE id = ANY($1::bigint[])', [uids]
    );
    const cMap: Record<string, Partial<ContinuousContactRow>> = Object.fromEntries(cs.map(c => [c.id, c]));

    const valid: ContinuousWaRecipient[] = [];
    for (const e of entries) {
      const exit = await this._exitReason(e.unified_id, e.item_id, e.id);
      if (exit) {
        await db.query(`UPDATE gtm_journey_entries SET status='exited', exit_reason=$2, next_fire_at=NULL, updated_at=NOW() WHERE id=$1`, [e.id, exit]);
        exited++; continue;
      }
      const c = cMap[e.unified_id] || {};
      if (String(c.wa_unsubscribe || '').toLowerCase() === 'yes') { await this.advance(e.id, journeyId, nodeId); continue; }
      const phone = String(c.mobile || '').replace(/\D/g, '');
      if (phone.length < 10 || !waCh || !waTpl) {
        await logEvent(e.id, 'action_blocked', { reason: phone.length < 10 ? 'no_mobile' : 'missing_chathead_config' });
        await this.advance(e.id, journeyId, nodeId);
        continue;
      }
      valid.push({ e, c, phone });
    }
    if (!valid.length) return { broadcasts: 0, sent: 0, exited };

    // Send type 'single' (WA_JOURNEY_SINGLE_SEND): one ChatHead single-send per contact.
    const single = isSingleSend(node.data?.waSendMode);
    const singlePlan = single ? await planWaSingle({ templateId: waTpl as string | number, channelId: waCh }) : null;
    if (singlePlan?.kind === 'retry') {
      console.warn(`[Continuous] WhatsApp single journey=${journeyId} node=${nodeId} template=${waTpl}: ${singlePlan.error} — will retry`);
      return { broadcasts: 0, sent: 0, exited };
    }
    if (singlePlan?.kind === 'blocked') {
      const { kind: _k, ...why } = singlePlan;
      for (const v of valid) {
        await logEvent(v.e.id, 'action_blocked', { ...why, templateId: waTpl });
        await this.advance(v.e.id, journeyId, nodeId);
      }
      return { broadcasts: 0, sent: 0, exited };
    }

    // Standard vs carousel .data — from ChatHead's templates/get (WA_JOURNEY_CAROUSEL).
    // A single send has no .data file, so it skips this.
    const plan: WaSendPlan = single ? { kind: 'standard' } : await planWaSend({ templateId: waTpl, savedFormat: node.data?.waTemplateFormat, cards: node.data?.waCards });
    if (plan.kind === 'retry') {
      // Nothing sent, nothing advanced: the rows are reclaimed after the 10-min window.
      console.warn(`[Continuous] WhatsApp journey=${journeyId} node=${nodeId} template=${waTpl}: ${plan.error} — will retry`);
      return { broadcasts: 0, sent: 0, exited };
    }
    if (plan.kind === 'blocked') {
      const { kind: _k, ...why } = plan;
      for (const v of valid) {
        await logEvent(v.e.id, 'action_blocked', { ...why, templateId: waTpl });
        await this.advance(v.e.id, journeyId, nodeId);
      }
      return { broadcasts: 0, sent: 0, exited };
    }
    const carousel = plan.kind === 'carousel' ? plan.carousel : null;

    // Batch-fetch the triggering events so each recipient's .data record can carry the
    // SAME dynamic keys the email uses (item_name, item_image, …) — resolved per entry
    // via placeholderResolver. No event → item keys resolve blank and are omitted.
    const evIds = [...new Set(valid.map(v => v.e.last_event_id).filter(Boolean))];
    const evMap: Record<string, PlaceholderEvent> = {};
    if (evIds.length) {
      const { rows: evs } = await db.query<PlaceholderEvent & { event_id: string }>(
        `SELECT event_id, event_name, page_url, page_title, raw_payload, created_at
         FROM gtm_events WHERE event_id = ANY($1::bigint[])`, [evIds]
      );
      for (const ev of evs) evMap[ev.event_id] = ev;
    }

    // Item completeness — drop entries whose product fields are incomplete (parity with the
    // email guard): never send a WhatsApp card with a blank name/price/image/currency/city/url
    // (or placeholder junk like "NA"). Non-item sends (no item context) are unaffected.
    const complete: ContinuousWaRecipient[] = [];
    for (const v of valid) {
      const ev = evMap[v.e.last_event_id!] || { raw_payload: {} };
      // A carousel row carries no item_* keys (only card images), so the item guard doesn't apply.
      if (!carousel && isItemBased(ev.event_name!, v.e.item_id)) {
        // Check the ACTUAL .data values we send (buildWaVars) — same as the per-message path.
        const miss = missingItemFields(buildWaVars({ contact: v.c, event: ev, payload: ev.raw_payload }));
        if (miss.length) {
          await logEvent(v.e.id, 'action_blocked', { reason: 'missing_item_fields', missing: miss });
          SkipLogService.record({ journeyId, channel: 'whatsapp', eventRow: ev as NonNullable<Parameters<typeof SkipLogService.record>[0]>['eventRow'], itemId: v.e.item_id, missing: miss, contact: v.c });
          await this.advance(v.e.id, journeyId, nodeId);
          continue;
        }
      }
      complete.push(v);
    }
    if (!complete.length) return { broadcasts: 0, sent: 0, exited };

    // WhatsApp frequency cap — same rule as email (default 3 / 24h per recipient).
    // Capped entries advance without sending (logged action_blocked, like the email path).
    const sendable: ContinuousWaRecipient[] = [];
    for (const v of complete) {
      const cap = await reserveWaSend({ unifiedId: v.e.unified_id, email: v.c.email, phone: v.phone });
      if (cap.allowed) { sendable.push(v); continue; }
      await logEvent(v.e.id, 'action_blocked', { reason: 'frequency_capped', count: cap.count });
      await this.advance(v.e.id, journeyId, nodeId);
    }
    if (!sendable.length) return { broadcasts: 0, sent: 0, exited };

    // product_affinity_* / service_affinity_* for every recipient — one query.
    const affMap = await getAffinityVarsMany(sendable.map(v => v.e.unified_id));

    // ── Single send: one ChatHead single-send call per contact ──
    if (singlePlan?.kind === 'single') {
      let sent = 0;
      for (const v of sendable) {
        const ev = evMap[v.e.last_event_id!] || { raw_payload: {} };
        const vars = withWaUtm(buildWaVars({ contact: v.c, event: ev, payload: ev.raw_payload, affinity: affMap.get(String(v.e.unified_id)) }),
                               { journeyId, nodeId, unifiedId: v.e.unified_id });
        const params = singleSendParams(singlePlan, vars as Record<string, unknown>);
        const r = params.missing
          ? { ok: false as const, error: `missing_template_vars:${params.missing.join(',')}` }
          : await ChatHeadV1Service.sendSingle({ number: singlePlan.number, phone: v.phone, templateCode: singlePlan.templateCode,
                                                 templateVars: params.templateVars, buttonVars: params.buttonVars });
        if (!r.ok) releaseWaSend({ unifiedId: v.e.unified_id, email: v.c.email, phone: v.phone });
        const status = r.ok ? 'sent' : (params.missing ? 'blocked' : 'failed');
        await db.query(
          `INSERT INTO whatsapp_send_log
             (unified_id, phone, contact_name, channel_id, template_id, template_name,
              journey_id, node_id, external_id, status, source, error, sent_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'gtm_journey',$11,
                   CASE WHEN $10='sent' THEN NOW() ELSE NULL END)`,
          [v.c.id, v.phone, v.c.name || null, parseInt(waCh as string), parseInt(waTpl as string),
           node.data?.waTemplateName || null, journeyId, nodeId, r.ok ? r.wamid : null,
           status, r.ok ? null : String(r.error).slice(0, 500)]
        ).catch(() => {});
        await logEvent(v.e.id, r.ok ? 'action_sent' : (params.missing ? 'action_blocked' : 'action_failed'),
          { channel: 'whatsapp', single: true, wamid: r.ok ? r.wamid : null, ...(r.ok ? {} : { error: r.error }) });
        await this.advance(v.e.id, journeyId, nodeId);
        if (r.ok) sent++;
      }
      console.log(`[Continuous] WhatsApp SINGLE journey=${journeyId} node=${nodeId} sent=${sent}/${sendable.length}`);
      return { broadcasts: 0, sent, exited };
    }

    // ── ONE ChatHead broadcast for the whole group ──
    let result: Awaited<ReturnType<typeof ChatHeadV1Service.sendBroadcast>> | { success: false; error: string; broadcast?: undefined };
    try {
      result = await ChatHeadV1Service.sendBroadcast({
        contacts:     sendable.map(v => {
          const ev = evMap[v.e.last_event_id!] || { raw_payload: {} };
          return { phone: v.phone, name: v.c.name || '',
                   vars: withWaUtm(buildWaVars({ contact: v.c, event: ev, payload: ev.raw_payload, affinity: affMap.get(String(v.e.unified_id)) }),
                                   { journeyId, nodeId, unifiedId: v.e.unified_id }) };
        }),
        channelId:    parseInt(waCh as string),
        channelName:  node.data?.waChannelName || null,
        templateId:   parseInt(waTpl as string),
        templateName: node.data?.waTemplateName || null,
        name:         `gtm journey ${journeyId} ${nodeId} (${sendable.length})`,
        sendTime:     new Date(Date.now() + 60 * 1000),
        carousel,
        headerMedia:  typeof node.data?.waImage === 'string' ? node.data.waImage : null,
      });
    } catch (err) { result = { success: false, error: (err as Error).message }; }
    // Failed broadcast → give the reserved cap slots back (failures don't consume quota).
    if (!result?.success) for (const v of sendable) releaseWaSend({ unifiedId: v.e.unified_id, email: v.c.email, phone: v.phone });

    const ok      = !!result?.success;
    const bcastId = result?.broadcast?.id ?? null;
    const extId   = result?.broadcast?.chatheadBroadcastId != null ? String(result.broadcast.chatheadBroadcastId) : null;

    // Per-recipient log + advance (each entry independent). Advance on failure too —
    // retrying would re-broadcast (dup sends); the failure is recorded instead.
    for (const v of sendable) {
      await db.query(
        `INSERT INTO whatsapp_send_log
           (unified_id, phone, contact_name, channel_id, template_id, template_name,
            journey_id, node_id, broadcast_id, external_id, status, source, error, sent_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'gtm_journey',$12,
                 CASE WHEN $11='sent' THEN NOW() ELSE NULL END)`,
        [v.c.id, v.phone, v.c.name || null, parseInt(waCh as string), parseInt(waTpl as string),
         node.data?.waTemplateName || null, journeyId, nodeId, bcastId, extId,
         ok ? 'sent' : 'failed', ok ? null : String(result?.error || 'broadcast failed').slice(0, 500)]
      ).catch(() => {});
      await logEvent(v.e.id, ok ? 'action_sent' : 'action_failed', { channel: 'whatsapp', bulk: true, broadcastId: extId, recipients: sendable.length });
      await this.advance(v.e.id, journeyId, nodeId);
    }
    console.log(`[Continuous] WhatsApp BULK broadcast journey=${journeyId} node=${nodeId} recipients=${sendable.length} status=${ok ? 'sent' : 'FAILED'} chId=${extId || '-'}`);
    return { broadcasts: 1, sent: sendable.length, exited };
  }

  /**
   * ADVANCE — called by the worker after a node's email sends successfully.
   * Walks to the next action node (summing wait-node delays); sets next_fire_at so the
   * cron fires it later, or completes the row at the end of the sequence.
   */
  static async advance(entryId: number | string, journeyId: number | string, currentNodeId: string) {
    const { rows: [jf] } = await db.query<{ nodes: JourneyNode[] | null; edges: JourneyEdge[] | null }>('SELECT nodes, edges FROM journey_flows WHERE journey_id = $1', [journeyId]);
    const next = GtmJourneyService._nextStep(jf?.nodes || [], jf?.edges || [], currentNodeId);
    if (next?.nodeId) {
      await db.query(
        `UPDATE gtm_journey_entries
         SET current_node_id=$2, next_fire_at=NOW() + ($3 || ' milliseconds')::interval,
             last_enqueued_at=NULL, updated_at=NOW()
         WHERE id=$1`,
        [entryId, next.nodeId, String(Math.round(next.delayMs))]
      );
      return { advancedTo: next.nodeId, delayMs: next.delayMs };
    }
    await db.query(
      `UPDATE gtm_journey_entries SET status='completed', exit_reason='completed', next_fire_at=NULL, updated_at=NOW() WHERE id=$1`,
      [entryId]
    );
    return { completed: true };
  }

  /** Exit conditions re-checked at every node: unsubscribe + per-item purchase. */
  static async _exitReason(unifiedId: number | string, itemId: string | number | null | undefined, entryId?: number | string | null) {
    const { rows: [c] } = await db.query<{ email_unsubscribe: string | null }>('SELECT email_unsubscribe FROM unified_contacts WHERE id = $1', [unifiedId]);
    if (String(c?.email_unsubscribe || '').toLowerCase() === 'yes') return 'unsubscribed';
    if (itemId && itemId !== '_noitem') {
      const { rows: [b] } = await db.query<{ '?column?': number }>(
        `SELECT 1 FROM gtm_events WHERE unified_id = $1 AND event_name = 'purchase'
           AND COALESCE(raw_payload->>'itemId','') = $2
           AND created_at >= COALESCE((SELECT entered_at FROM gtm_journey_entries WHERE id = $3), '-infinity'::timestamptz)
         LIMIT 1`,
        [unifiedId, String(itemId), entryId ?? null]
      );
      if (b) return 'purchased';
    }
    return null;
  }
}

export default ContinuousJourneyService;
