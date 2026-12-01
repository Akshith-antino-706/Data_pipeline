/**
 * JourneyArchiveDetailService — the journey detail page (/journeys/:id) rebuilt from the S3
 * archive instead of the live database, so the Journey Archive copy (/journeys/archive/:id)
 * shows the same screen and can be checked against the live page before rows leave RDS.
 *
 * Each function returns the SAME shape as the live endpoint it stands in for:
 *   archiveDetail()           ← GET /journeys/:id               (JourneyService.getById, rollup fast path)
 *   archiveCampaign()         ← GET /journeys/:id/campaign-analytics
 *   archiveActivity()         ← GET /journeys/:id/timeline + /not-sent   (from journey_events.csv.gz)
 *   archiveEntriesIndex()/archiveEntriesPage() ← GET /journeys/:id/entries (journey_entries + email_send_log)
 *
 * What the archive does not hold (reported in `missing` so the page can say so):
 *   journey_node_rankings (AI-ranking badge), journey_skip_log (pre-send skips), and the
 *   contacts table (People shows the email each person was sent, from email_send_log).
 *   Archives made since every channel is archived also hold journey_contacts (the contact snapshot),
 *   chathead_broadcasts, journey_skip_log and journey_node_rankings — used when present.
 *
 * Pure functions over parsed CSV rows / record streams; routes/journeyArchive.ts does the S3 I/O.
 */
import { pgTimeMs } from './JourneyArchiveTableService.js';

type Row = Record<string, string | null>;
type Stat = Record<string, unknown> & { node_id?: string | null };
interface FlowNode { id: string; type?: string; data?: Record<string, unknown> }

/**
 * What an archive is still missing, worded for the screen: archives made before a file was added
 * lack it until the nightly back-fill brings them up to date.
 */
export function archiveGaps(tables: Record<string, unknown>, extras: Record<string, unknown> | undefined): string[] {
  const has = (t: string) => Object.hasOwn(tables || {}, t);
  const gaps: string[] = [];
  if (!has('journey_contacts')) gaps.push('contact snapshot (People shows only the email or phone each person was sent; no names or booking status)');
  if (!has('chathead_broadcasts')) gaps.push('WhatsApp delivered / read / clicked counts');
  if (!has('journey_node_rankings')) gaps.push('AI-ranking badge');
  if (!has('journey_skip_log')) gaps.push('pre-send skips');
  if (!extras?.channel_messages) gaps.push('WhatsApp / SMS / RCS message previews');
  if (!extras?.node_conversions) gaps.push('“booked after this email” per step');
  return gaps;
}

// ── Typed journey_flows row ─────────────────────────────────────────────

/** column → Postgres data_type, from the archive's _columns.csv (table,ordinal,column,data_type). */
export function columnTypes(columnsCsvRows: Row[], table: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of columnsCsvRows) if (r.table_name === table && r.column_name) out[r.column_name] = r.data_type || 'text';
  return out;
}

/** A CSV row back to the types the live query returns (numbers, booleans, JSON, ISO timestamps). */
export function typedRow(row: Row, types: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const t = types[k] || 'text';
    if (v === null) { out[k] = null; continue; }
    if (t === 'jsonb' || t === 'json') { try { out[k] = JSON.parse(v); } catch { out[k] = null; } }
    else if (t === 'boolean') out[k] = v === 't' || v === 'true';
    else if (/^(integer|smallint|real|double precision)$/.test(t)) out[k] = Number(v);
    else if (t.startsWith('timestamp')) { const ms = pgTimeMs(v); out[k] = ms === null ? v : new Date(ms).toISOString(); }
    else out[k] = v;                     // text, bigint and numeric stay strings, as node-pg returns them
  }
  return out;
}

// ── GET /journeys/:id ───────────────────────────────────────────────────

const n0 = (v: unknown) => Number(v) || 0;

/**
 * Same object JourneyService.getById returns for a fixed journey on its rollup fast path —
 * which is the path every archived (completed, rolled-up) journey takes live.
 */
export function archiveDetail({ flow, stats, unsubRows, customSegmentName, rankingRows = [] }: {
  flow: Record<string, unknown>; stats: Stat[]; unsubRows: Row[]; customSegmentName: string | null; rankingRows?: Row[];
}) {
  const journey: Record<string, unknown> = { ...flow, custom_segment_name: customSegmentName };
  if (!journey.segment_name && customSegmentName) journey.segment_name = customSegmentName;

  const rollupByNode: Record<string, Stat> = {};
  let rollupAll: Stat | null = null;
  for (const r of stats) {
    if (r.node_id === '__ALL__') rollupAll = r; else if (r.node_id) rollupByNode[String(r.node_id)] = r;
  }

  const unsubUsers = new Set<string>();
  const unsubByNode: Record<string, Set<string>> = {};
  for (const u of unsubRows) {
    const who = u.unified_id ?? u.email ?? u.id ?? '';
    unsubUsers.add(who);
    if (u.node_id) (unsubByNode[u.node_id] ||= new Set()).add(who);
  }
  const entryStats = { ...((rollupAll?.entry_stats as Record<string, unknown>) || {}), unsubscribed_from_journey: unsubUsers.size };
  const nodeUnsubCounts = Object.fromEntries(Object.entries(unsubByNode).map(([k, s]) => [k, s.size]));

  const nodeAnalytics: Array<{ node_id: string; event_type: string; channel: string; event_count: number }> = [];
  for (const [nid, r] of Object.entries(rollupByNode)) {
    for (const [et, v] of [['action_sent', n0(r.sent)], ['action_failed', n0(r.failed)]] as [string, number][]) {
      if (v > 0) nodeAnalytics.push({ node_id: nid, event_type: et, channel: String(r.channel || 'email'), event_count: v });
    }
  }

  const nodes = (Array.isArray(journey.nodes) ? journey.nodes : []) as FlowNode[];
  const node_statuses: Record<string, string> = {};
  for (const n of nodes) node_statuses[n.id] = journey.status === 'draft' ? 'pending' : 'completed';

  const nodeEntryCounts = Object.entries(rollupByNode).map(([nid, r]) => ({
    node_id: nid, triggered: n0(r.entries), exited: n0(r.dist_exited_booked) + n0(r.dist_exited_unsub),
  }));

  const node_stats: Record<string, Record<string, number>> = {};
  for (const [nid, r] of Object.entries(rollupByNode)) {
    const d = { snapshot: n0(r.dist_snapshot), active: n0(r.dist_active), completed: n0(r.dist_completed), exited_booked: n0(r.dist_exited_booked), exited_unsub: n0(r.dist_exited_unsub) };
    const total = d.snapshot + d.active + d.completed + d.exited_booked + d.exited_unsub;
    if (total === 0) continue;
    node_stats[nid] = { snapshot: d.snapshot, active: d.active, exited_booked: d.exited_booked, exited_unsubscribed: d.exited_unsub, completed: d.completed, total };
  }

  // AI-ranking badge, as live: 'claude' if any ranking of the step used Claude, else 'fallback'.
  const node_ranking_sources: Record<string, string> = {};
  for (const r of rankingRows) {
    if (!r.node_id) continue;
    if (r.source === 'claude') node_ranking_sources[r.node_id] = 'claude';
    else if (!node_ranking_sources[r.node_id]) node_ranking_sources[r.node_id] = 'fallback';
  }

  return { ...journey, entryStats, nodeAnalytics, nodeEntryCounts, nodeUnsubCounts, node_statuses, node_stats, node_ranking_sources, _fast: true };
}

// ── GET /journeys/:id/campaign-analytics ────────────────────────────────

export interface WaNodeStats { sent: number; failed: number; delivered: number; opened: number; clicked: number }

/**
 * WhatsApp numbers per step, exactly as the live detail page computes them: sent / failed from the
 * send log; delivered / opened / clicked summed over the step's ChatHead broadcasts (each counted once).
 */
export function archiveWhatsAppByNode(sendLog: Row[], broadcasts: Row[]): Record<string, WaNodeStats> {
  const counters = new Map(broadcasts.map(b => [String(b.chathead_broadcast_id), b]));
  const out: Record<string, WaNodeStats> = {};
  const seen: Record<string, Set<string>> = {};
  for (const r of sendLog) {
    if (!r.node_id) continue;
    const n = out[r.node_id] ||= { sent: 0, failed: 0, delivered: 0, opened: 0, clicked: 0 };
    n.sent++;
    if (r.status === 'failed') n.failed++;
    const ext = r.external_id;
    if (!ext || (seen[r.node_id] ||= new Set()).has(ext)) continue;
    seen[r.node_id].add(ext);
    const b = counters.get(ext);
    if (b) { n.delivered += n0(b.delivered_count); n.opened += n0(b.opened_count); n.clicked += n0(b.clicked_count); }
  }
  return out;
}

/** Same shape as JourneyService.getJourneyCampaignAnalytics: engagement maps from the archived rollup, as live. */
export function archiveCampaign({ flow, stats, botWindowSec, whatsappByNode = {} }: {
  flow: Record<string, unknown>; stats: Stat[]; botWindowSec: number; whatsappByNode?: Record<string, WaNodeStats>;
}) {
  const perNode = stats.filter(r => r.node_id && r.node_id !== '__ALL__');
  const all = stats.find(r => r.node_id === '__ALL__');
  const map = (k: string) => Object.fromEntries(perNode.map(r => [String(r.node_id), n0(r[k])]));
  const opens = map('opened'), clicks = map('clicked'), delivered = map('delivered'), bounced = map('bounced');
  const human_opens = map('human_opened'), human_clicks = map('human_clicked'), landed = map('landed');
  const targetCount = all ? n0(all.target_count) : 0;

  // Live reads per-step rows from the `campaigns` table, which journeys no longer write (no journey
  // has a row there), so live always returns []. Returning [] too keeps this copy identical to the
  // live page; the per-step numbers come from the rollup maps above, exactly as live.
  const campaigns: Array<{ sent_count: string; fail_count: string }> = [];
  const sum = (m: Record<string, number>) => Object.values(m).reduce((s, v) => s + v, 0);
  const totals = {
    total_sent: campaigns.reduce((s, c) => s + n0(c.sent_count), 0), total_delivered: sum(delivered), total_read: sum(opens),
    total_clicked: sum(clicks), total_bounced: sum(bounced), total_failed: campaigns.reduce((s, c) => s + n0(c.fail_count), 0),
    total_conversions: 0, total_revenue: 0, total_human_opens: sum(human_opens), total_human_clicks: sum(human_clicks), total_landed_clicks: sum(landed),
  };
  const statsAsOf = perNode.reduce<string | null>((m, r) => { const v = r.computed_at as string | null; return v && (!m || v > m) ? v : m; }, null);
  return {
    journey: flow, campaigns, totals, target_count: targetCount, clicks, gtm_clicks: clicks, opens, human_opens, human_clicks,
    landed_clicks: landed, bot_window_sec: botWindowSec, delivered_by_node: delivered, bounced_by_node: bounced, whatsapp_by_node: whatsappByNode,
    stats_as_of: statsAsOf,
  };
}

// ── GET /journeys/:id/timeline + /not-sent (one pass over journey_events) ─

const TIMELINE_EVENTS = new Set(['action_sent', 'action_blocked', 'action_failed', 'condition_evaluated', 'converted']);
const IST_OFFSET = 5.5 * 60 * 60 * 1000;   // the live timeline labels times in IST; kept identical
const toIST = (ms: number | null) => (ms == null ? null : new Date(ms + IST_OFFSET).toISOString().replace('T', ' ').slice(0, 16) + ' IST');

export async function archiveActivity({ events, flow, calcNextFireAt, skipRows = [] }: {
  events: AsyncIterable<Row>; flow: Record<string, unknown>; skipRows?: Row[];
  calcNextFireAt: (node: FlowNode, from: Date) => Date | null;
}) {
  const perNode = new Map<string, { first: number; last: number; entries: Set<string> }>();
  const blocked = new Map<string, Map<string, number>>();
  for await (const e of events) {
    const node = e.node_id, type = e.event_type;
    if (!node || !type) continue;
    if (type === 'action_blocked') {
      let reason = 'blocked';
      try { reason = (JSON.parse(e.details || 'null') as { reason?: string } | null)?.reason || 'blocked'; } catch { /* keep 'blocked' */ }
      const m = blocked.get(node) || new Map<string, number>();
      m.set(reason, (m.get(reason) || 0) + 1);
      blocked.set(node, m);
    }
    if (!TIMELINE_EVENTS.has(type)) continue;
    const at = pgTimeMs(e.created_at);
    if (at === null) continue;
    const s = perNode.get(node) || { first: at, last: at, entries: new Set<string>() };
    if (at < s.first) s.first = at;
    if (at > s.last) s.last = at;
    if (e.entry_id) s.entries.add(e.entry_id);
    perNode.set(node, s);
  }

  // Timeline — the live algorithm with an empty "active entries" set (an archived journey has none).
  const nodes = (Array.isArray(flow.nodes) ? flow.nodes : []) as FlowNode[];
  const lastEvent = [...perNode.values()].reduce<number | null>((m, s) => (m === null || s.last > m ? s.last : m), null);
  const start = flow.scheduled_start_at ? Date.parse(String(flow.scheduled_start_at)) : Date.now();
  let rolling = new Date(lastEvent ?? start);
  const timeline = nodes.map(node => {
    const ev = perNode.get(node.id);
    const label = (node.data?.label as string) || node.type;
    if (ev) {
      rolling = new Date(ev.last);
      return { nodeId: node.id, nodeType: node.type, label, status: 'completed', triggeredAt: toIST(ev.first), completedAt: toIST(ev.last), nextFireAt: null, predictedAt: null, entryCount: ev.entries.size };
    }
    const predicted = calcNextFireAt(node, rolling);
    if (predicted) rolling = predicted;
    return {
      nodeId: node.id, nodeType: node.type, label, status: 'pending', triggeredAt: null, completedAt: null, nextFireAt: null,
      predictedAt: toIST(predicted ? predicted.getTime() : null), entryCount: 0,
      sendHour: (node.data?.sendHour as string) || null, waitDays: node.type === 'wait' ? (node.data?.waitDays ?? 1) : null,
    };
  });

  // Not sent — same shape as JourneyService.getJourneyNotSent: blocked events per step, plus the
  // journey's pre-send skips (journey_skip_log) counted by reason only, as live.
  const byReason: Record<string, number> = {};
  const byNode: Record<string, { total: number; byReason: Record<string, number> }> = {};
  let total = 0;
  for (const [node, m] of blocked) {
    const entry = byNode[node] = { total: 0, byReason: {} as Record<string, number> };
    for (const [reason, n] of m) { total += n; entry.total += n; entry.byReason[reason] = n; byReason[reason] = (byReason[reason] || 0) + n; }
  }
  for (const r of skipRows) {
    const reason = (r.missing_keys || 'skipped').toLowerCase();
    total++;
    byReason[reason] = (byReason[reason] || 0) + 1;
  }
  return {
    timeline: { journeyId: Number(flow.journey_id), journeyStatus: flow.status, scheduledStartAt: toIST(flow.scheduled_start_at ? Date.parse(String(flow.scheduled_start_at)) : null), timeline },
    notSent: { total, byReason, byNode },
  };
}

// ── GET /journeys/:id/entries (people list) ─────────────────────────────

/**
 * One text value per row, stored as ONE joined string plus offsets. Keeping each value as its
 * own string would retain the whole parsed file (V8 keeps a substring's parent chunk alive):
 * ~300 MB for a 750k-person journey instead of ~40 MB.
 */
export interface TextColumn { blob: string; lower: string; offsets: Uint32Array }

function textColumn(values: Array<string | undefined>): TextColumn {
  const offsets = new Uint32Array(values.length + 1);
  let pos = 0;
  for (let i = 0; i < values.length; i++) { offsets[i] = pos; pos += (values[i] || '').length + 1; }
  offsets[values.length] = pos;
  const blob = values.map(v => (v || '').replace(/\n/g, ' ')).join('\n') + '\n';   // a flat, new string
  return { blob, lower: blob.toLowerCase(), offsets };
}
const textAt = (c: TextColumn, i: number): string | null => {
  const v = c.blob.slice(c.offsets[i], c.offsets[i + 1] - 1);
  return v || null;
};
/** Rows whose value contains `q` (already lower-case): one indexOf scan over the joined text. */
function textMatches(c: TextColumn, q: string, into: Uint8Array) {
  for (let at = c.lower.indexOf(q); at !== -1; at = c.lower.indexOf(q, at + 1)) {
    let lo = 0, hi = c.offsets.length - 2;                 // binary search: the row holding `at`
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (c.offsets[mid] <= at) lo = mid; else hi = mid - 1; }
    if (at + q.length < c.offsets[lo + 1]) into[lo] = 1;   // match must not run into the next row
  }
}

/** Every person in the journey, held column-wise so a 750k-person journey stays ~80 MB. */
export interface EntriesIndex {
  size: number;
  entryId: Float64Array; customerId: Float64Array;
  node: Uint16Array; status: Uint8Array; exitReason: Uint16Array; track: Uint8Array;
  enteredAt: Float64Array; completedAt: Float64Array; convertedAt: Float64Array; nextFireAt: Float64Array;
  name: TextColumn; email: TextColumn; phone: TextColumn; booking: TextColumn;
  dict: { node: string[]; status: string[]; exitReason: string[]; track: string[] };
  order: Uint32Array;      // newest entry first (live: ORDER BY entered_at DESC)
}

/**
 * Each person's contact details come from `contactSources`, best first: the contact snapshot
 * (journey_contacts: name, email, mobile, booking_status), then each channel's send log (email
 * from email_send_log; phone + name from whatsapp_send_log / sms_send_log). The first non-empty
 * value of each field wins. Each source is opened only after every entry is read, so its S3 stream
 * is not left idle while the (large) entries file is parsed.
 */
export type ContactSource = () => Promise<AsyncIterable<Row>>;
export async function archiveEntriesIndex(entries: AsyncIterable<Row>, contactSources: ContactSource[] = [], expected = 0): Promise<EntriesIndex> {
  let cap = Math.max(1024, expected);
  const grow = <T extends Float64Array | Uint16Array | Uint8Array>(a: T, n: number): T => { const b = new (a.constructor as new (n: number) => T)(n); b.set(a); return b; };
  let entryId = new Float64Array(cap), customerId = new Float64Array(cap), enteredAt = new Float64Array(cap), completedAt = new Float64Array(cap);
  let convertedAt = new Float64Array(cap), nextFireAt = new Float64Array(cap), node = new Uint16Array(cap), exitReason = new Uint16Array(cap);
  let status = new Uint8Array(cap), track = new Uint8Array(cap);
  const dict = { node: [] as string[], status: [] as string[], exitReason: [''] as string[], track: [''] as string[] };
  const ids = { node: new Map<string, number>(), status: new Map<string, number>(), exitReason: new Map<string, number>([['', 0]]), track: new Map<string, number>([['', 0]]) };
  const code = (k: keyof typeof ids, v: string | null) => {
    const key = v ?? '';
    let c = ids[k].get(key);
    if (c === undefined) { c = dict[k].length; dict[k].push(key); ids[k].set(key, c); }
    return c;
  };
  const ts = (v: string | null) => pgTimeMs(v) ?? NaN;
  let n = 0;
  const byCustomer = new Map<number, number>();
  for await (const r of entries) {
    if (n === cap) {
      cap *= 2;
      entryId = grow(entryId, cap); customerId = grow(customerId, cap); enteredAt = grow(enteredAt, cap); completedAt = grow(completedAt, cap);
      convertedAt = grow(convertedAt, cap); nextFireAt = grow(nextFireAt, cap); node = grow(node, cap); exitReason = grow(exitReason, cap);
      status = grow(status, cap); track = grow(track, cap);
    }
    entryId[n] = Number(r.entry_id); customerId[n] = Number(r.customer_id);
    node[n] = code('node', r.current_node_id); status[n] = code('status', r.status); exitReason[n] = code('exitReason', r.exit_reason); track[n] = code('track', r.track);
    enteredAt[n] = ts(r.entered_at); completedAt[n] = ts(r.completed_at); convertedAt[n] = ts(r.converted_at); nextFireAt[n] = ts(r.next_fire_at);
    byCustomer.set(customerId[n], n);
    n++;
  }
  const blank = () => Array.from<string | undefined>({ length: n });
  const name = blank(), email = blank(), phone = blank(), booking = blank();
  for (const open of contactSources) {
    for await (const r of await open()) {
      const i = byCustomer.get(Number(r.unified_id));
      if (i === undefined) continue;
      const nm = r.name || r.contact_name, ph = r.mobile || r.phone;
      if (nm && !name[i]) name[i] = nm;
      if (r.email && !email[i]) email[i] = r.email;
      if (ph && !phone[i]) phone[i] = ph;
      if (r.booking_status && !booking[i]) booking[i] = r.booking_status;
    }
  }
  const order = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => (enteredAt[b] || 0) - (enteredAt[a] || 0) || entryId[b] - entryId[a]);
  return {
    size: n, entryId: entryId.subarray(0, n), customerId: customerId.subarray(0, n), node: node.subarray(0, n), status: status.subarray(0, n),
    exitReason: exitReason.subarray(0, n), track: track.subarray(0, n), enteredAt: enteredAt.subarray(0, n), completedAt: completedAt.subarray(0, n),
    convertedAt: convertedAt.subarray(0, n), nextFireAt: nextFireAt.subarray(0, n), name: textColumn(name), email: textColumn(email),
    phone: textColumn(phone), booking: textColumn(booking), dict, order,
  };
}

/** One page, same shape and filters as JourneyService.getEntries (search: name, email or phone). */
export function archiveEntriesPage(ix: EntriesIndex, { page = 1, limit = 50, status, q }: { page?: number; limit?: number; status?: string; q?: string }) {
  const statusCode = status ? ix.dict.status.indexOf(status) : -1;
  const search = (q ?? '').trim().slice(0, 100).toLowerCase();
  const iso = (ms: number) => (Number.isNaN(ms) ? null : new Date(ms).toISOString());
  let found: Uint8Array | null = null;
  if (search && !search.includes('\n')) {
    found = new Uint8Array(ix.size);
    textMatches(ix.name, search, found);
    textMatches(ix.email, search, found);
    textMatches(ix.phone, search, found);
  }
  const match = (i: number) => (!status || ix.status[i] === statusCode) && (!found || found[i] === 1);
  const from = (Math.max(1, page) - 1) * limit;
  const data: Array<Record<string, unknown>> = [];
  let total = 0;
  for (const i of ix.order) {
    if (!match(i)) continue;
    if (total >= from && data.length < limit) {
      data.push({
        entry_id: String(ix.entryId[i]), customer_id: String(ix.customerId[i]), current_node_id: ix.dict.node[ix.node[i]] || null,
        status: ix.dict.status[ix.status[i]], entered_at: iso(ix.enteredAt[i]), completed_at: iso(ix.completedAt[i]), converted_at: iso(ix.convertedAt[i]),
        exit_reason: ix.dict.exitReason[ix.exitReason[i]] || null, next_fire_at: iso(ix.nextFireAt[i]), track: ix.dict.track[ix.track[i]] || null,
        name: textAt(ix.name, i), email: textAt(ix.email, i), phone: textAt(ix.phone, i), booking_status: textAt(ix.booking, i),
      });
    }
    total++;
  }
  return { data, total, page, limit };
}
