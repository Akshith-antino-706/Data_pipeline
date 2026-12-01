import { describe, it, expect } from 'vitest';
import { CHANNEL_SEND_LOGS, REQUIRED_FILES, unarchivableChannels } from '../src/services/JourneyArchiveService.js';
import { archiveDetail, archiveGaps, archiveWhatsAppByNode, archiveActivity, archiveEntriesIndex, archiveEntriesPage } from '../src/services/JourneyArchiveDetailService.js';

async function* rows(list: Array<Record<string, string | null>>) { for (const r of list) yield r; }

describe('archive job: every channel', () => {
  it('has a send log for email, WhatsApp, SMS and RCS', () => {
    expect(CHANNEL_SEND_LOGS).toEqual({ email: 'email_send_log', whatsapp: 'whatsapp_send_log', sms: 'sms_send_log', rcs: 'journey_events' });
  });

  it('refuses a journey with a step on a channel whose sends are not archived (e.g. push)', () => {
    const n = (channel?: string, type = 'action') => ({ id: 'x', type, data: channel ? { channel } : {} });
    expect(unarchivableChannels([n('email'), n('WhatsApp'), n('sms'), n('rcs'), n()])).toEqual([]);   // no channel = email
    expect(unarchivableChannels([n('email'), n('push'), n('telegram'), n('push', 'wait')])).toEqual(['push', 'telegram']);
    expect(unarchivableChannels(null)).toEqual([]);
  });

  it('a complete archive holds every channel log, the WhatsApp counters, contacts, skips, rankings and the messages', () => {
    for (const f of ['email_send_log.csv.gz', 'whatsapp_send_log.csv.gz', 'sms_send_log.csv.gz', 'journey_events.csv.gz', 'chathead_broadcasts.csv.gz',
      'journey_contacts.csv.gz', 'journey_skip_log.csv.gz', 'journey_node_rankings.csv.gz', 'channel_messages.json.gz', 'node_conversions.json.gz', 'email_templates.json.gz', '_columns.csv']) {
      expect(REQUIRED_FILES, f).toContain(f);
    }
  });
});

describe('archive screen: every channel', () => {
  it('WhatsApp step numbers match the live page: sends from the log, counters once per broadcast', () => {
    const log = [
      { node_id: 'n1', status: 'sent', external_id: 'b1' }, { node_id: 'n1', status: 'sent', external_id: 'b1' },
      { node_id: 'n1', status: 'failed', external_id: 'b2' }, { node_id: 'n2', status: 'sent', external_id: null },
    ];
    const counters = [
      { chathead_broadcast_id: 'b1', delivered_count: '100', opened_count: '40', clicked_count: '3' },
      { chathead_broadcast_id: 'b2', delivered_count: '5', opened_count: '1', clicked_count: '0' },
    ];
    expect(archiveWhatsAppByNode(log, counters)).toEqual({
      n1: { sent: 3, failed: 1, delivered: 105, opened: 41, clicked: 3 },
      n2: { sent: 1, failed: 0, delivered: 0, opened: 0, clicked: 0 },
    });
  });

  it('shows the AI-ranking badge from the archived rankings', () => {
    const d = archiveDetail({ flow: { nodes: [] }, stats: [], unsubRows: [], customSegmentName: null, rankingRows: [
      { node_id: 'n1', source: 'fallback' }, { node_id: 'n1', source: 'claude' }, { node_id: 'n2', source: 'fallback_no_api_key' },
    ] }) as { node_ranking_sources: Record<string, string> };
    expect(d.node_ranking_sources).toEqual({ n1: 'claude', n2: 'fallback' });
  });

  it('counts pre-send skips in "not sent", like live', async () => {
    const a = await archiveActivity({ events: rows([]), flow: { nodes: [] }, calcNextFireAt: () => null,
      skipRows: [{ missing_keys: 'FREQUENCY_CAPPED' }, { missing_keys: null }, { missing_keys: 'frequency_capped' }] });
    expect(a.notSent).toEqual({ total: 3, byReason: { frequency_capped: 2, skipped: 1 }, byNode: {} });
  });

  it('People: contact snapshot first, then the channel logs; phone and booking status, searchable by phone', async () => {
    const t = '2026-10-23 10:00:00+00';
    const ix = await archiveEntriesIndex(rows([
      { entry_id: '1', customer_id: '100', current_node_id: 'n1', status: 'completed', entered_at: t, completed_at: null, converted_at: null, exit_reason: null, next_fire_at: null, track: null },
      { entry_id: '2', customer_id: '101', current_node_id: 'n1', status: 'completed', entered_at: t, completed_at: null, converted_at: null, exit_reason: null, next_fire_at: null, track: null },
    ]), [
      async () => rows([{ unified_id: '100', name: 'Ana', email: 'ana@x.com', mobile: null, booking_status: 'BOOKED' }]),
      async () => rows([{ unified_id: '100', phone: '971500000001', contact_name: 'Ana WA' }, { unified_id: '101', phone: '971500000002', contact_name: 'Bo' }]),
    ]);
    const p = archiveEntriesPage(ix, {});
    expect(p.data.map(r => [r.entry_id, r.name, r.email, r.phone, r.booking_status])).toEqual([
      ['2', 'Bo', null, '971500000002', null],
      ['1', 'Ana', 'ana@x.com', '971500000001', 'BOOKED'],
    ]);
    expect(archiveEntriesPage(ix, { q: '0002' }).data.map(r => r.entry_id)).toEqual(['2']);
  });

  it('lists only what this archive is missing', () => {
    expect(archiveGaps({}, undefined)).toHaveLength(6);
    const all = { journey_contacts: {}, chathead_broadcasts: {}, journey_node_rankings: {}, journey_skip_log: {} };
    expect(archiveGaps(all, { channel_messages: {}, node_conversions: {} })).toEqual([]);
    expect(archiveGaps(all, { channel_messages: {} })).toEqual(['“booked after this email” per step']);
  });
});
