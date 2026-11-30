import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Result = { rows: unknown[]; rowCount?: number };
const m = vi.hoisted(() => ({
  query: vi.fn<(sql: string, params?: unknown[]) => Promise<Result>>(),
  clientQuery: vi.fn<(sql: string, params?: unknown[]) => Promise<Result>>(),
}));
vi.mock('../src/config/database.js', () => {
  const client = { query: m.clientQuery, release: vi.fn() };
  return { default: { query: m.query, connect: async () => client }, query: m.query, transaction: vi.fn() };
});

import { refreshJourney } from '../src/services/JourneyStatsService.js';

const node = (id: string, channel: string) => ({ id, type: 'action', data: { label: id, channel } });
const life = { entries: 10, booked: 0, exited_booked: 0, exited_unsub: 0 };

function route(nodes: unknown[], rows: { wa?: unknown[]; waEng?: unknown[]; sms?: unknown[]; rcs?: unknown[] } = {}) {
  m.query.mockImplementation(async (sql) => {
    if (sql.includes('FROM journey_flows WHERE journey_id')) return { rows: [{ journey_id: 1, name: 'J', status: 'completed', journey_type: 'normal', nodes }] };
    if (sql.includes('AS booked')) return { rows: [life] };
    if (sql.includes('chathead_broadcasts')) return { rows: rows.waEng ?? [] };
    if (sql.includes('FROM whatsapp_send_log')) return { rows: rows.wa ?? [] };
    if (sql.includes('FROM sms_send_log')) return { rows: rows.sms ?? [] };
    if (sql.includes("channel = 'rcs'")) return { rows: rows.rcs ?? [] };
    return { rows: [] };
  });
}
const inserted = () => m.clientQuery.mock.calls.filter(([s]) => s.includes('INSERT INTO journey_node_stats')).map(([, p]) => p ?? []);
const row = (id: string) => inserted().find(p => p[1] === id) ?? [];
// 0-based INSERT params: entries 8, sent 12, sends_today 13, delivered 14, opened 16, clicked 18, failed 23
const I = { entries: 8, sent: 12, delivered: 14, opened: 16, clicked: 18, failed: 23 };

beforeEach(() => {
  m.query.mockReset(); m.clientQuery.mockReset();
  m.clientQuery.mockResolvedValue({ rows: [] });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('refreshJourney counts every channel', () => {
  it('WhatsApp: sends from the send log, delivered / opened / clicked from the ChatHead counters', async () => {
    route([node('node_1', 'whatsapp')], {
      wa: [{ node_id: 'node_1', entries: '22254', sent: '22254', failed: '0', sends_today: '0', delivered: '0' }],
      waEng: [{ node_id: 'node_1', delivered: '8762', opened: '4165', clicked: '12' }],
    });
    await refreshJourney('1');
    const r = row('node_1');
    expect([r[I.entries], r[I.sent], r[I.failed], r[I.delivered], r[I.opened], r[I.clicked]]).toEqual([22254, 22254, 0, 8762, 4165, 12]);
    expect(row('__ALL__')[I.sent]).toBe(22254);
  });

  it('SMS (sends + delivered) and RCS (sends from journey_events) are counted too', async () => {
    route([node('s', 'sms'), node('r', 'rcs')], {
      sms: [{ node_id: 's', entries: '100', sent: '95', failed: '5', sends_today: '0', delivered: '90' }],
      rcs: [{ node_id: 'r', entries: '40', sent: '38', failed: '2' }],
    });
    await refreshJourney('1');
    expect([row('s')[I.sent], row('s')[I.failed], row('s')[I.delivered]]).toEqual([95, 5, 90]);
    expect([row('r')[I.sent], row('r')[I.failed]]).toEqual([38, 2]);
    expect(row('__ALL__')[I.sent]).toBe(133);
  });

  it('an email-only journey runs none of the other-channel queries', async () => {
    route([node('node_1', 'email')]);
    await refreshJourney('1');
    const sqls = m.query.mock.calls.map(([s]) => s);
    expect(sqls.some(s => s.includes('whatsapp_send_log') || s.includes('sms_send_log') || s.includes("channel = 'rcs'"))).toBe(false);
  });
});
