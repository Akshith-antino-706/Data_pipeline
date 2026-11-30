import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import type { JourneySendJobData } from '../src/types/queueJobs.js';

type Processor = (job: Job<JourneySendJobData>) => Promise<void>;

const m = vi.hoisted(() => ({
  processors: new Map<string, (job: unknown) => Promise<void>>(),
  query: vi.fn(),
  broadcast: vi.fn(),
  plan: vi.fn(),
  reserveWaSend: vi.fn(),
  releaseWaSend: vi.fn(),
  planSingle: vi.fn(),
  isSingle: vi.fn(),
  sendSingle: vi.fn(),
}));

vi.mock('bullmq', () => {
  class Worker {
    constructor(name: string, fn: (job: unknown) => Promise<void>) { m.processors.set(name, fn); }
    on(): this { return this; }
    close(): Promise<void> { return Promise.resolve(); }
  }
  return { Worker };
});
vi.mock('../src/services/queue/index.js', () => ({ getConnection: vi.fn(() => ({})) }));
vi.mock('../src/config/database.js', () => ({ default: { query: m.query }, query: m.query }));
vi.mock('../src/services/GupshupService.js', () => ({ default: {} }));
vi.mock('../src/services/EmailRenderer.js', () => ({ default: {} }));
vi.mock('../src/services/ChatHeadV1Service.js', () => ({ default: { sendBroadcast: m.broadcast, sendSingle: m.sendSingle } }));
vi.mock('../src/services/waSendPlan.js', async (orig) => ({
  ...(await orig<typeof import('../src/services/waSendPlan.js')>()),
  planWaSend: m.plan, planWaSingle: m.planSingle, isSingleSend: m.isSingle, waCarouselEnabled: () => true,
}));
vi.mock('../src/services/affinityVars.js', () => ({ getAffinityVars: vi.fn(async () => ({})), usesAffinity: vi.fn(() => false), fillAffinityVars: vi.fn() }));
vi.mock('../src/services/channels/ChatheadEmailChannel.js', () => ({ ChatheadEmailChannel: {} }));
vi.mock('../src/services/channels/JourneyEmailSender.js', () => ({ sendJourneyEmail: vi.fn() }));
vi.mock('../src/services/JourneyService.js', () => ({ default: { calculateNextFireAt: vi.fn(), processJourney: vi.fn() }, getOrGenerateNodeEmail: vi.fn() }));
vi.mock('../src/services/SendTrackService.js', () => ({ SendTrackService: {} }));
vi.mock('../src/services/WelcomeEmailService.js', () => ({ default: {} }));
vi.mock('../src/services/GtmJourneyService.js', () => ({ default: {} }));
vi.mock('../src/utils/emailFrequencyCap.js', () => ({ reserveSend: vi.fn(), releaseSend: vi.fn(), reserveWaSend: m.reserveWaSend, releaseWaSend: m.releaseWaSend }));
vi.mock('ioredis', () => ({ default: class { on(): this { return this; } } }));

let processWA: Processor;
beforeAll(async () => {
  const { startWorkers } = await import('../src/services/queue/workers.js');
  startWorkers();
  processWA = m.processors.get('journey-wa') as Processor;
});

const CAROUSEL = { cards: [{ media: 'https://cdn/f1.jpg', urls: [null] }, { media: 'https://cdn/suhani.jpg', urls: [null] }], vars: [] };
const job = (over: Partial<JourneySendJobData> = {}): Job<JourneySendJobData> => ({
  attemptsMade: 0, opts: { attempts: 3 },
  data: { entryId: 1, customerId: 'c1', journeyId: '9', nodeId: 'n1', channel: 'whatsapp', templateId: '1503', phone: '971500000001',
    waChannelId: '191', waTemplateId: '1503', waTemplateFormat: 'carousel', waCards: null, edges: [], nodes: {}, ...over },
} as unknown as Job<JourneySendJobData>);
const events = () => m.query.mock.calls.filter(c => String(c[0]).includes('INSERT INTO journey_events'))
  .map(c => ({ type: (c[1] as unknown[])[2], details: JSON.parse(String((c[1] as unknown[])[4])) as Record<string, unknown> }));

beforeEach(() => {
  for (const f of [m.query, m.broadcast, m.plan, m.reserveWaSend, m.releaseWaSend, m.planSingle, m.isSingle, m.sendSingle]) f.mockReset();
  m.isSingle.mockImplementation((mode: unknown) => mode === 'single');
  m.query.mockResolvedValue({ rows: [], rowCount: 0 });
  m.reserveWaSend.mockResolvedValue({ allowed: true, count: 0 });
  m.broadcast.mockResolvedValue({ success: true, broadcast: { chatheadBroadcastId: 77 } });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('processWA — carousel plan', () => {
  it('carousel: sendBroadcast gets the spec and empty vars', async () => {
    m.plan.mockResolvedValue({ kind: 'carousel', carousel: CAROUSEL });
    await processWA(job());
    expect(m.plan).toHaveBeenCalledWith({ templateId: '1503', savedFormat: 'carousel', cards: null });
    const arg = m.broadcast.mock.calls[0][0] as { carousel: unknown; contacts: Array<{ vars: Record<string, unknown> }> };
    expect(arg.carousel).toEqual(CAROUSEL);
    expect(arg.contacts[0].vars).toEqual({});
    expect(events()[0].type).toBe('action_sent');
  });

  it('standard: carousel null and the usual resolved vars', async () => {
    m.plan.mockResolvedValue({ kind: 'standard' });
    await processWA(job({ waTemplateFormat: null }));
    const arg = m.broadcast.mock.calls[0][0] as { carousel: unknown; contacts: Array<{ vars: Record<string, unknown> }> };
    expect(arg.carousel).toBeNull();
    expect(arg.contacts[0].vars).toHaveProperty('0_url');
  });

  it('blocked: no send, no cap slot, action_blocked with the reason', async () => {
    m.plan.mockResolvedValue({ kind: 'blocked', reason: 'carousel_media_missing', card: 1 });
    await processWA(job());
    expect(m.broadcast).not.toHaveBeenCalled();
    expect(m.reserveWaSend).not.toHaveBeenCalled();
    expect(events()[0]).toEqual({ type: 'action_blocked', details: { reason: 'carousel_media_missing', card: 1, templateId: '1503' } });
  });

  it('retry: throws so BullMQ retries — nothing sent, nothing logged', async () => {
    m.plan.mockResolvedValue({ kind: 'retry', reason: 'template_lookup_failed', error: 'down' });
    await expect(processWA(job())).rejects.toThrow(/template lookup failed: down/);
    expect(m.broadcast).not.toHaveBeenCalled();
    expect(m.reserveWaSend).not.toHaveBeenCalled();
    expect(events()).toHaveLength(0);
  });
});

describe('processWA — single send', () => {
  const SINGLE = { kind: 'single', number: '97142087412', templateCode: 'f1_code', varNames: ['name'], dynamicButton: false };
  const activeAt = (node: string) => m.query.mockImplementation((sql: string) => Promise.resolve(
    sql.includes('SELECT current_node_id, status') ? { rows: [{ current_node_id: node, status: 'active' }] } : { rows: [], rowCount: 0 }));
  const sjob = (over: Partial<JourneySendJobData> = {}) => job({ waSendMode: 'single', name: 'Rocky', ...over });
  const sendLog = () => (m.query.mock.calls.find(c => String(c[0]).includes('INSERT INTO whatsapp_send_log'))?.[1] ?? []) as unknown[];

  it('sends one single-send call with the template vars, logs the wamid, no broadcast', async () => {
    activeAt('n1');
    m.planSingle.mockResolvedValue(SINGLE);
    m.sendSingle.mockResolvedValue({ ok: true, wamid: 'wamid.X' });
    await processWA(sjob());
    expect(m.planSingle).toHaveBeenCalledWith({ templateId: '1503', channelId: '191' });
    expect(m.plan).not.toHaveBeenCalled();
    expect(m.broadcast).not.toHaveBeenCalled();
    expect(m.sendSingle).toHaveBeenCalledWith({ number: '97142087412', phone: '971500000001', templateCode: 'f1_code', templateVars: ['Rocky'], buttonVars: [] });
    expect([sendLog()[6], sendLog()[7]]).toEqual(['wamid.X', 'sent']);
    expect(events()[0].type).toBe('action_sent');
  });

  it('a failed single send is logged and NOT retried (no throw)', async () => {
    activeAt('n1');
    m.planSingle.mockResolvedValue(SINGLE);
    m.sendSingle.mockResolvedValue({ ok: false, error: 'Can not send Message at this time!' });
    await expect(processWA(sjob())).resolves.toBeUndefined();
    expect(sendLog()[7]).toBe('failed');
    expect(m.releaseWaSend).toHaveBeenCalledTimes(1);
    expect(events()[0].type).toBe('action_failed');
  });

  it('missing template variable → blocked, nothing sent', async () => {
    activeAt('n1');
    m.planSingle.mockResolvedValue({ ...SINGLE, varNames: ['tour_one'] });
    await processWA(sjob());
    expect(m.sendSingle).not.toHaveBeenCalled();
    expect(sendLog()[7]).toBe('blocked');
    expect(events()[0].type).toBe('action_blocked');
  });

  it('stale job (entry already past this node) → skipped, nothing sent or logged', async () => {
    activeAt('n2');
    await processWA(sjob());
    expect(m.planSingle).not.toHaveBeenCalled();
    expect(m.sendSingle).not.toHaveBeenCalled();
    expect(events()).toHaveLength(0);
  });

  it('unsupported channel → action_blocked before the frequency cap', async () => {
    activeAt('n1');
    m.planSingle.mockResolvedValue({ kind: 'blocked', reason: 'single_send_unsupported_channel', channelId: '40' });
    await processWA(sjob({ waChannelId: '40' }));
    expect(m.reserveWaSend).not.toHaveBeenCalled();
    expect(events()[0]).toEqual({ type: 'action_blocked', details: { reason: 'single_send_unsupported_channel', channelId: '40', templateId: '1503' } });
  });
});
