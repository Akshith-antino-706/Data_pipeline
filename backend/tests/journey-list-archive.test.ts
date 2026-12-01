import { describe, it, expect, vi, afterEach } from 'vitest';
import { archiveForJourneyList } from '../src/services/JourneyListArchiveService.js';
import type { Querier } from '../src/services/JourneyListArchiveService.js';

const db = (liveIds: number[]) => {
  const query = vi.fn(async () => ({ rows: liveIds.map(journey_id => ({ journey_id })) }));
  return { query, q: { query } as unknown as Querier };
};
afterEach(() => { delete process.env.JOURNEY_LIST_ARCHIVE_UNION; delete process.env.JOURNEY_LIST_ARCHIVE_TIMEOUT_MS; vi.restoreAllMocks(); });

describe('archiveForJourneyList', () => {
  it('flag off → undefined, no S3 or database read', async () => {
    const src = { ids: vi.fn(async () => [1]), flowRows: vi.fn(async () => []) };
    const q = db([]);
    expect(await archiveForJourneyList(q.q, src)).toBeUndefined();
    expect(src.ids).not.toHaveBeenCalled();
    expect(q.query).not.toHaveBeenCalled();
  });
  it('loads flow rows only for archived journeys no longer in journey_flows', async () => {
    process.env.JOURNEY_LIST_ARCHIVE_UNION = 'true';
    const src = { ids: vi.fn(async () => [532, 533, 900]), flowRows: vi.fn(async (ids: number[]) => ids.map(journey_id => ({ journey_id }))) };
    const q = db([532, 533]);
    expect(await archiveForJourneyList(q.q, src)).toEqual({ ids: [532, 533, 900], rows: [{ journey_id: 900 }] });
    expect(q.query).toHaveBeenCalledWith(expect.stringMatching(/^SELECT journey_id FROM journey_flows WHERE journey_id = ANY/), [[532, 533, 900]]);
    expect(src.flowRows).toHaveBeenCalledWith([900]);
  });
  it('all archived journeys still live → no flow files read', async () => {
    process.env.JOURNEY_LIST_ARCHIVE_UNION = 'true';
    const src = { ids: vi.fn(async () => [532]), flowRows: vi.fn(async () => []) };
    expect(await archiveForJourneyList(db([532]).q, src)).toEqual({ ids: [532], rows: [] });
    expect(src.flowRows).not.toHaveBeenCalled();
  });
  it('S3 error or timeout → undefined (the list is served from the database alone)', async () => {
    process.env.JOURNEY_LIST_ARCHIVE_UNION = 'true';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await archiveForJourneyList(db([]).q, { ids: async () => { throw new Error('S3 down'); }, flowRows: async () => [] })).toBeUndefined();
    process.env.JOURNEY_LIST_ARCHIVE_TIMEOUT_MS = '20';
    expect(await archiveForJourneyList(db([]).q, { ids: () => new Promise<number[]>(() => {}), flowRows: async () => [] })).toBeUndefined();
  });
});
