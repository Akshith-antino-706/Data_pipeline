import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

type Result = { rows: unknown[]; rowCount?: number };

const m = vi.hoisted(() => ({
  query: vi.fn<(sql: string, params?: unknown[]) => Promise<Result>>(),
  broadcast: vi.fn<(a: Record<string, unknown>) => Promise<Record<string, unknown>>>(),
  plan: vi.fn<(a: Record<string, unknown>) => Promise<Record<string, unknown>>>(),
  enabled: vi.fn<() => boolean>(),
  planSingle: vi.fn<(a: Record<string, unknown>) => Promise<Record<string, unknown>>>(),
  isSingle: vi.fn<(mode: unknown) => boolean>(),
  affMany: vi.fn(async () => new Map()),
}));

vi.mock('../src/config/database.js', () => ({ default: { query: m.query }, query: m.query, transaction: vi.fn() }));
vi.mock('../src/services/queue/index.js', () => ({ enqueueBatch: vi.fn(), removeJourneyJobs: vi.fn(), queueCounts: vi.fn(), enqueueGtmJourney: vi.fn(), getConnection: vi.fn() }));
vi.mock('../src/config/cache.js', () => ({ del: vi.fn(), cached: vi.fn(), invalidate: vi.fn() }));
vi.mock('../src/services/PopularityService.js', () => ({ default: { runIdForBucket: (j: unknown) => `run_${String(j)}_d` } }));
vi.mock('../src/services/CustomSegmentService.js', () => ({ default: { getById: vi.fn(), buildSegmentSQL: vi.fn() } }));
vi.mock('../src/services/GtmJourneyService.js', () => ({ default: {} }));
vi.mock('../src/services/ChatHeadV1Service.js', () => ({ default: { sendBroadcast: m.broadcast } }));
vi.mock('../src/services/affinityVars.js', () => ({ getAffinityVarsMany: m.affMany }));
vi.mock('../src/services/waSendPlan.js', () => ({ planWaSend: m.plan, waCarouselEnabled: m.enabled, planWaSingle: m.planSingle, isSingleSend: m.isSingle }));

import JourneyService from '../src/services/JourneyService.js';
import type { JourneyActionJob } from '../src/types/journeyService.js';

const CAROUSEL = { cards: [{ media: 'https://cdn/f1.jpg', urls: [null] }, { media: 'https://cdn/suhani.jpg', urls: [null] }], vars: [] };

const job = (entryId: number, over: Record<string, unknown> = {}) => ({
  data: {
    entryId, customerId: 100 + entryId, journeyId: 9, nodeId: 'n1', runId: 'r', channel: 'whatsapp',
    templateId: '1503', htmlTemplateId: null, waChannelId: '191', waChannelName: 'ch', waTemplateId: '1503',
    waTemplateName: 'f1', waDataMode: null, waTemplateFormat: 'carousel', waCards: null,
    rcsTemplateCode: null, rcsTemplateName: null, rcsCustomParams: null, emailCredential: 'default',
    name: 'R', email: 'r@x', phone: `97150000000${entryId}`, isIndian: false, track: 'all', ...over,
  },
}) as unknown as JourneyActionJob;

const calls = (frag: string) => m.query.mock.calls.filter(([s]) => s.includes(frag));
let advance: MockInstance<typeof JourneyService._advanceEntry>;

beforeEach(() => {
  for (const f of [m.query, m.broadcast, m.plan, m.enabled, m.planSingle, m.isSingle]) f.mockReset();
  m.isSingle.mockImplementation(mode => mode === 'single');
  m.query.mockResolvedValue({ rows: [] });
  m.broadcast.mockResolvedValue({ success: true, broadcast: { id: 5, chatheadBroadcastId: 88 } });
  m.enabled.mockReturnValue(true);
  advance = vi.spyOn(JourneyService, '_advanceEntry').mockResolvedValue(undefined as never);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('JourneyService._sendWhatsAppBatch — carousel', () => {
  it('standard plan: broadcast as today, carousel null', async () => {
    m.plan.mockResolvedValue({ kind: 'standard' });
    await JourneyService._sendWhatsAppBatch(9, [job(1, { waTemplateFormat: null })], [], {});
    expect(m.plan).toHaveBeenCalledWith({ templateId: '1503', savedFormat: null, cards: null });
    const arg = m.broadcast.mock.calls[0][0];
    expect(arg.carousel).toBeNull();
    expect((arg.contacts as Array<{ vars: Record<string, unknown> }>)[0].vars).toHaveProperty('0_url');
  });

  it('carousel plan: one broadcast with the spec, no resolver vars, entries logged + advanced', async () => {
    m.plan.mockResolvedValue({ kind: 'carousel', carousel: CAROUSEL });
    await JourneyService._sendWhatsAppBatch(9, [job(1), job(2)], [], {});
    expect(m.broadcast).toHaveBeenCalledTimes(1);
    const arg = m.broadcast.mock.calls[0][0];
    expect(arg.carousel).toEqual(CAROUSEL);
    expect((arg.contacts as Array<{ vars: Record<string, unknown> }>).every(c => Object.keys(c.vars).length === 0)).toBe(true);
    expect(m.affMany).not.toHaveBeenCalled();
    expect(calls('INSERT INTO whatsapp_send_log')).toHaveLength(2);
    expect(advance).toHaveBeenCalledTimes(2);
  });

  it('blocked plan: no broadcast, action_blocked with the reason, entries advanced', async () => {
    m.plan.mockResolvedValue({ kind: 'blocked', reason: 'carousel_url_missing', card: 1, button: 0 });
    await JourneyService._sendWhatsAppBatch(9, [job(1), job(2)], [], {});
    expect(m.broadcast).not.toHaveBeenCalled();
    const ev = calls('INSERT INTO journey_events');
    expect(ev).toHaveLength(2);
    expect(JSON.parse(String(ev[0][1]?.[2]))).toEqual({ reason: 'carousel_url_missing', card: 1, button: 0, templateId: '1503' });
    expect(advance).toHaveBeenCalledTimes(2);
  });

  it('retry plan: no broadcast, no advance, enqueue stamp cleared for the next pass', async () => {
    m.plan.mockResolvedValue({ kind: 'retry', reason: 'template_lookup_failed', error: 'down' });
    await JourneyService._sendWhatsAppBatch(9, [job(1), job(2)], [], {});
    expect(m.broadcast).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    const reset = calls('SET last_run_id = NULL, last_enqueued_at = NULL');
    expect(reset).toHaveLength(1);
    expect(reset[0][1]).toEqual([[1, 2]]);
  });
});

describe('JourneyService.startJourney — carousel check', () => {
  const journey = (data: Record<string, unknown>) => ({
    journey_id: 9, status: 'draft', snapshot_count: 10, journey_type: 'fixed', scheduled_start_at: null,
    nodes: [{ id: 'n1', type: 'action', data: { channel: 'whatsapp', label: 'WA carousel', waTemplateId: '1600', ...data } }],
  });

  it('blocked carousel → refuses to start with the card named', async () => {
    m.query.mockImplementation(async (sql: string) => (sql.includes('SELECT * FROM journey_flows') ? { rows: [journey({ waTemplateFormat: 'carousel' })] } : { rows: [] }));
    m.plan.mockResolvedValue({ kind: 'blocked', reason: 'carousel_media_missing', card: 0 });
    await expect(JourneyService.startJourney(9, { manual: true })).rejects.toThrow('WhatsApp node "WA carousel": carousel card 1 has no image URL');
  });

  it('single node on a channel without single send → refuses to start', async () => {
    m.enabled.mockReturnValue(false);
    m.query.mockImplementation(async (sql: string) => (sql.includes('SELECT * FROM journey_flows')
      ? { rows: [journey({ waSendMode: 'single', waChannelId: '40' })] } : { rows: [] }));
    m.planSingle.mockResolvedValue({ kind: 'blocked', reason: 'single_send_unsupported_channel', channelId: '40' });
    await expect(JourneyService.startJourney(9, { manual: true })).rejects.toThrow('WhatsApp node "WA carousel": single send isn\'t available on channel 40 — use Broadcast.');
  });

  it('flag off → no lookup', async () => {
    m.enabled.mockReturnValue(false);
    m.query.mockImplementation(async (sql: string) => (sql.includes('SELECT * FROM journey_flows') ? { rows: [journey({})] } : { rows: [{ cnt: '0' }] }));
    await expect(JourneyService.startJourney(9, { manual: true })).rejects.toThrow(/No users snapshotted/);
    expect(m.plan).not.toHaveBeenCalled();
  });
});
