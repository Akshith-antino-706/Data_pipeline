/**
 * The archive side of the Journeys list (GET /api/v3/journeys): the list shows the journeys in
 * the database ∪ the journeys copied to the S3 archive, one row per id.
 *
 * Off unless JOURNEY_LIST_ARCHIVE_UNION=true. Never blocks or breaks the list: if the archive
 * is slow or unreachable the list is served from the database alone (and `archive` is omitted).
 * Only reads: one S3 listing (cached), one id lookup on journey_flows, and the small flow files
 * of journeys that are archived but no longer in the database.
 */

export interface Querier {
  query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface ArchiveSource {
  ids(): Promise<number[]>;
  flowRows(ids: number[]): Promise<Array<Record<string, unknown>>>;
}

export interface ListArchive { ids: number[]; rows: Array<Record<string, unknown>> }

export const listArchiveEnabled = () => process.env.JOURNEY_LIST_ARCHIVE_UNION === 'true';
const TIMEOUT_MS = () => parseInt(process.env.JOURNEY_LIST_ARCHIVE_TIMEOUT_MS || '', 10) || 4000;

async function load(db: Querier, src: ArchiveSource): Promise<ListArchive> {
  const ids = await src.ids();
  if (!ids.length) return { ids, rows: [] };
  const { rows } = await db.query<{ journey_id: number | string }>(
    'SELECT journey_id FROM journey_flows WHERE journey_id = ANY($1::int[])', [ids]);
  const live = new Set(rows.map(r => Number(r.journey_id)));
  const gone = ids.filter(id => !live.has(id));
  return { ids, rows: gone.length ? await src.flowRows(gone) : [] };
}

/** The archive part of the list, or undefined (flag off, S3 slow/unreachable). */
export async function archiveForJourneyList(db: Querier, src: ArchiveSource): Promise<ListArchive | undefined> {
  if (!listArchiveEnabled()) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      load(db, src),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), TIMEOUT_MS()); }),
    ]);
  } catch (err) {
    console.warn(`[journeys] list without archive: ${(err as Error).message}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
