import { describe, it, expect } from 'vitest';
import {
  archiveActivity, archiveCampaign, archiveDetail, archiveEntriesIndex, archiveEntriesPage, columnTypes, typedRow,
} from '../src/services/JourneyArchiveDetailService.js';

async function* rows(list: Array<Record<string, string | null>>) { for (const r of list) yield r; }

const NODES = [
  { id: 'node_0', type: 'trigger', data: { label: 'Entry' } },
  { id: 'node_1', type: 'action', data: { label: 'KL Activities', channel: 'email', emailTemplateId: '9' } },
  { id: 'node_2', type: 'wait', data: { label: 'Wait', waitDays: 1 } },
];
const FLOW = { journey_id: 527, name: '23rd October - AD Activities', status: 'completed', journey_type: 'normal', nodes: NODES, edges: [], scheduled_start_at: '2026-10-23T12:00:00.000Z' };
const STATS = [
  { node_id: '__ALL__', target_count: 748131, entry_stats: { total_entries: '747117', completed: '747113', active: '0', exited_booked: '0', exited_unsubscribed: '4', pre_existing_unsub: 4 } },
  { node_id: 'node_1', channel: 'email', entries: 747117, sent: 746800, failed: 17, opened: 40000, clicked: 900, human_opened: 39000, human_clicked: 850, landed: 3, delivered: 0, bounced: 0,
    dist_snapshot: 0, dist_active: 0, dist_completed: 747113, dist_exited_booked: 0, dist_exited_unsub: 4, computed_at: '2026-11-29T10:00:00Z' },
];

describe('typedRow / columnTypes', () => {
  it('turns archived CSV text back into the types the live query returns', () => {
    const types = columnTypes([
      { table_name: 'journey_flows', column_name: 'journey_id', data_type: 'bigint' },
      { table_name: 'journey_flows', column_name: 'nodes', data_type: 'jsonb' },
      { table_name: 'journey_flows', column_name: 'test_mode', data_type: 'boolean' },
      { table_name: 'journey_flows', column_name: 'snapshot_count', data_type: 'integer' },
      { table_name: 'journey_flows', column_name: 'created_at', data_type: 'timestamp with time zone' },
      { table_name: 'other', column_name: 'nodes', data_type: 'text' },
    ], 'journey_flows');
    expect(typedRow({ journey_id: '527', nodes: '[{"id":"n"}]', test_mode: 'f', snapshot_count: '747117', created_at: '2026-10-23 12:00:00+00', name: null }, types))
      .toEqual({ journey_id: '527', nodes: [{ id: 'n' }], test_mode: false, snapshot_count: 747117, created_at: '2026-10-23T12:00:00.000Z', name: null });
  });
});

describe('archiveDetail (= GET /journeys/:id fast path)', () => {
  it('rebuilds entry stats, per-step analytics, statuses and unsubscribes from the archived files', () => {
    const d = archiveDetail({
      flow: FLOW, stats: STATS, customSegmentName: 'UAE B2C',
      unsubRows: [{ unified_id: '1', node_id: 'node_1' }, { unified_id: '1', node_id: 'node_1' }, { unified_id: '2', node_id: 'node_1' }],
    }) as Record<string, unknown>;
    expect(d).toMatchObject({
      name: '23rd October - AD Activities', segment_name: 'UAE B2C', _fast: true, node_ranking_sources: {},
      entryStats: { total_entries: '747117', completed: '747113', unsubscribed_from_journey: 2 },
      nodeUnsubCounts: { node_1: 2 },
      node_statuses: { node_0: 'completed', node_1: 'completed', node_2: 'completed' },
      nodeEntryCounts: [{ node_id: 'node_1', triggered: 747117, exited: 4 }],
      node_stats: { node_1: { completed: 747113, exited_unsubscribed: 4, active: 0, total: 747117 } },
    });
    expect(d.nodeAnalytics).toEqual([
      { node_id: 'node_1', event_type: 'action_sent', channel: 'email', event_count: 746800 },
      { node_id: 'node_1', event_type: 'action_failed', channel: 'email', event_count: 17 },
    ]);
  });
});

describe('archiveCampaign (= GET /journeys/:id/campaign-analytics)', () => {
  it('serves the rollup maps exactly like live, with no campaign rows (live has none)', () => {
    const c = archiveCampaign({ flow: FLOW, stats: STATS, botWindowSec: 15 });
    expect(c.opens).toEqual({ node_1: 40000 });
    expect(c.gtm_clicks).toEqual({ node_1: 900 });
    expect(c.human_opens).toEqual({ node_1: 39000 });
    expect(c.target_count).toBe(748131);
    expect(c.campaigns).toEqual([]);
    expect(c.totals).toMatchObject({ total_sent: 0, total_failed: 0, total_read: 40000, total_clicked: 900, total_human_opens: 39000 });
    expect(c.stats_as_of).toBe('2026-11-29T10:00:00Z');
  });
});

describe('archiveActivity (= /timeline + /not-sent)', () => {
  it('builds the per-step timeline and not-sent reasons from the archived events', async () => {
    const t = (iso: string) => iso.replace('T', ' ').replace('Z', '+00');
    const a = await archiveActivity({
      flow: FLOW,
      calcNextFireAt: (_n, from) => new Date(from.getTime() + 86_400_000),
      events: rows([
        { entry_id: '1', node_id: 'node_1', event_type: 'action_sent', created_at: t('2026-10-23T12:01:00Z'), details: null },
        { entry_id: '2', node_id: 'node_1', event_type: 'action_sent', created_at: t('2026-10-23T16:00:00Z'), details: null },
        { entry_id: '3', node_id: 'node_1', event_type: 'action_blocked', created_at: t('2026-10-23T13:00:00Z'), details: '{"reason":"frequency_capped"}' },
        { entry_id: '4', node_id: 'node_1', event_type: 'action_blocked', created_at: t('2026-10-23T13:00:00Z'), details: 'not json' },
        { entry_id: '1', node_id: 'node_0', event_type: 'trigger_fired', created_at: t('2026-10-23T12:00:00Z'), details: null },
      ]),
    });
    expect(a.notSent).toEqual({ total: 2, byReason: { frequency_capped: 1, blocked: 1 }, byNode: { node_1: { total: 2, byReason: { frequency_capped: 1, blocked: 1 } } } });
    const tl = a.timeline.timeline;
    expect(tl.map(x => [x.nodeId, x.status, x.entryCount])).toEqual([['node_0', 'pending', 0], ['node_1', 'completed', 4], ['node_2', 'pending', 0]]);
    expect(tl[1]).toMatchObject({ triggeredAt: '2026-10-23 17:31 IST', completedAt: '2026-10-23 21:30 IST' });
  });
});

describe('archiveEntriesIndex / archiveEntriesPage (= GET /journeys/:id/entries)', () => {
  const t = (iso: string) => iso.replace('T', ' ').replace('Z', '+00');
  const build = () => archiveEntriesIndex(
    rows([
      { entry_id: '10', customer_id: '100', current_node_id: 'node_1', status: 'completed', entered_at: t('2026-10-23T10:00:00Z'), completed_at: t('2026-10-23T12:00:00Z'), converted_at: null, exit_reason: null, next_fire_at: null, track: 'rest' },
      { entry_id: '11', customer_id: '101', current_node_id: 'node_1', status: 'exited', entered_at: t('2026-10-23T11:00:00Z'), completed_at: null, converted_at: null, exit_reason: 'unsubscribed', next_fire_at: null, track: 'indian' },
      { entry_id: '12', customer_id: '102', current_node_id: 'node_1', status: 'completed', entered_at: t('2026-10-23T09:00:00Z'), completed_at: null, converted_at: null, exit_reason: null, next_fire_at: null, track: 'rest' },
    ]),
    [async () => rows([
      { unified_id: '100', email: 'Ana@Example.com', contact_name: 'Ana' },
      { unified_id: '101', email: 'bo@gmail.com', contact_name: null },
      { unified_id: '999', email: 'not.in.journey@x.com', contact_name: 'X' },
    ])],
  );

  it('lists people newest first with the name and email the journey sent to', async () => {
    const p = archiveEntriesPage(await build(), { page: 1, limit: 2 });
    expect(p.total).toBe(3);
    expect(p.data.map(r => [r.entry_id, r.name, r.email, r.status, r.exit_reason, r.track])).toEqual([
      ['11', null, 'bo@gmail.com', 'exited', 'unsubscribed', 'indian'],
      ['10', 'Ana', 'Ana@Example.com', 'completed', null, 'rest'],
    ]);
    expect(p.data[1]).toMatchObject({ entered_at: '2026-10-23T10:00:00.000Z', completed_at: '2026-10-23T12:00:00.000Z', phone: null, booking_status: null });
    expect(archiveEntriesPage(await build(), { page: 2, limit: 2 }).data.map(r => r.entry_id)).toEqual(['12']);
  });

  it('filters by status and searches name or email (case-insensitive, never across rows)', async () => {
    const ix = await build();
    expect(archiveEntriesPage(ix, { status: 'exited' }).data.map(r => r.entry_id)).toEqual(['11']);
    expect(archiveEntriesPage(ix, { q: 'ANA' }).data.map(r => r.entry_id)).toEqual(['10']);
    expect(archiveEntriesPage(ix, { q: 'gmail' }).data.map(r => r.entry_id)).toEqual(['11']);
    expect(archiveEntriesPage(ix, { q: 'com\nbo' }).total).toBe(3);          // a newline can't match across rows (ignored)
    expect(archiveEntriesPage(ix, { q: 'example.combo' }).total).toBe(0);
    expect(archiveEntriesPage(ix, { q: 'nobody' }).total).toBe(0);
  });
});
