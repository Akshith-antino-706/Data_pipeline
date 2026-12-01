import { Router } from 'express';
import type { Request, Response } from 'express';
import zlib from 'zlib';
import { S3Client, ListObjectsV2Command, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'stream';
import { requireRole } from '../middleware/auth.js';
import type { ArchiveRunOptions } from '../services/JourneyArchiveService.js';
import {
  archiveTableRow, archiveTablePage, archiveNodeRows, archiveDayStats, archiveTableCsv, csvRecords, filterArchiveRows, sortArchiveRows,
} from '../services/JourneyArchiveTableService.js';
import type { ArchiveTableQuery, ArchiveTableRow, DayStats } from '../services/JourneyArchiveTableService.js';
import {
  archiveActivity, archiveCampaign, archiveDetail, archiveEntriesIndex, archiveEntriesPage, archiveGaps, archiveWhatsAppByNode, columnTypes, typedRow,
} from '../services/JourneyArchiveDetailService.js';
import type { ContactSource, EntriesIndex } from '../services/JourneyArchiveDetailService.js';
const router = Router();

type CsvRow = Record<string, string | null>;
type Stat = Record<string, unknown> & { node_id?: string | null };

interface ManifestRef { key: string; month: string; journeyId: number }

/** manifest.json written by JourneyArchiveService (only the fields read here). */
interface ArchiveManifestDoc {
  tables?: Record<string, unknown>;
  extras?: { email_templates?: unknown; channel_messages?: unknown; node_conversions?: unknown };
  [k: string]: unknown;
}

interface ArchivedJourneyView {
  journey_id: number;
  completed_month: string;
  dir: string;
  manifest: ArchiveManifestDoc;
  flow: {
    name: string | null; description: string | null; status: string | null; journey_type: string;
    custom_segment_id: number | null; segment_id: number | null;
    created_at: string | null; updated_at: string | null; scheduled_start_at: string | null;
    nodes: unknown[]; edges: unknown[];
  };
  summary: Stat | null;
  nodes: Stat[];
  /** The whole archived journey_flows row (every column, as CSV text) — the detail copy needs all of it. */
  flowRow: CsvRow;
}

/** email_templates.json.gz written by JourneyArchiveService.exportEmailTemplates. */
interface TemplatesDoc {
  exported_at?: string;
  templates?: Record<string, unknown>;
  nodes?: Record<string, { template_id?: number | null } & Record<string, unknown>>;
}

// ── Journey archive viewer (read-only) ──
// Completed journeys exported to S3 live under
//   journeys/completed_month=YYYY-MM/journey_id=N/{manifest.json, <table>.csv.gz}
// Only the small files (manifest, journey_flows, journey_node_stats) are read here; the
// big tables (events, send logs, entries) are offered as short-lived signed download links.
// Never touches the database. Off unless ARCHIVE_VIEW_ENABLED=true.
// Credentials come from the default AWS chain (EC2 instance role in prod).
const ENABLED = () => process.env.ARCHIVE_VIEW_ENABLED === 'true';
const BUCKET = process.env.ARCHIVE_S3_BUCKET || 'rayna-journey-archive-022278165625';
const PREFIX = 'journeys/';
const KEY_RE = /^journeys\/completed_month=(\d{4}-\d{2})\/journey_id=(\d+)\/manifest\.json$/;
const DOWNLOAD_TTL = 900;                 // signed links valid 15 min
const CACHE_TTL_MS = 10 * 60 * 1000;      // archives are immutable; list refreshes every 10 min

let _s3: S3Client | undefined;
// Timeouts so a dropped S3 connection errors instead of leaving a download waiting forever.
const s3 = (): S3Client => (_s3 ||= new S3Client({
  region: process.env.ARCHIVE_S3_REGION || 'eu-north-1',
  requestHandler: { connectionTimeout: 10_000, socketTimeout: 60_000 },
}));

const cache = new Map<string, { at: number; value: unknown }>();
async function memo<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as T;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function getObject(key: string): Promise<string> {
  const out = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  if (!out.Body) throw new Error(`${key}: empty S3 object`);
  const buf = Buffer.from(await out.Body.transformToByteArray());
  return key.endsWith('.gz') ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8');
}

// RFC 4180 CSV as written by Postgres COPY ... (FORMAT csv, HEADER true): quoted fields may
// contain commas, newlines and doubled quotes. Unquoted empty field = NULL → null.
function parseCsv(text: string): CsvRow[] {
  const rows: Array<Array<string | null>> = [];
  let row: Array<string | null> = [], field = '', quoted = false, wasQuoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') { quoted = true; wasQuoted = true; }
    else if (c === ',') { row.push(wasQuoted || field ? field : null); field = ''; wasQuoted = false; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(wasQuoted || field ? field : null); rows.push(row);
      row = []; field = ''; wasQuoted = false;
    } else field += c;
  }
  if (field || wasQuoted || row.length) { row.push(wasQuoted || field ? field : null); rows.push(row); }
  const [header = [], ...body] = rows;
  return body.map(r => Object.fromEntries(header.map((h, i) => [h ?? '', r[i] ?? null])));
}

const toNum = (v: unknown): number | null => (v === null || v === '' ? null : Number(v));
const toJson = (v: string | null | undefined): unknown => { try { return v ? JSON.parse(v) : null; } catch { return null; } };

// journey_node_stats CSV → same shape the Analytics tab gets from /journeys/analytics/:id/nodes.
const STAT_NUMS = ['target_count', 'entries', 'booked', 'exited_booked', 'exited_unsub', 'sent', 'sends_today',
  'delivered', 'bounced', 'opened', 'human_opened', 'clicked', 'human_clicked', 'landed', 'gtm_events',
  'bot_window_sec', 'unsubscribed', 'failed'];
function normalizeStat(r: CsvRow): Stat {
  const out: Stat = { ...r, journey_id: toNum(r.journey_id) };
  for (const k of STAT_NUMS) out[k] = toNum(r[k]);
  out.entry_stats = toJson(r.entry_stats);
  return out;
}

async function listManifests(): Promise<ManifestRef[]> {
  const keys: ManifestRef[] = [];
  let token: string | undefined;
  do {
    const page = await s3().send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PREFIX, ContinuationToken: token }));
    for (const o of page.Contents || []) {
      if (!o.Key) continue;
      const m = KEY_RE.exec(o.Key);
      if (m) keys.push({ key: o.Key, month: m[1], journeyId: Number(m[2]) });
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

async function loadJourney({ key, month, journeyId }: ManifestRef): Promise<ArchivedJourneyView> {
  const dir = key.slice(0, -'manifest.json'.length);
  const [manifestText, flowsText, statsText] = await Promise.all([
    getObject(key),
    getObject(`${dir}journey_flows.csv.gz`),
    getObject(`${dir}journey_node_stats.csv.gz`).catch(() => ''),
  ]);
  const manifest = JSON.parse(manifestText) as ArchiveManifestDoc;
  const flow: CsvRow = parseCsv(flowsText)[0] || {};
  const stats = parseCsv(statsText).map(normalizeStat);
  return {
    journey_id: journeyId,
    completed_month: month,
    dir,
    manifest,
    flow: {
      name: flow.name ?? null, description: flow.description ?? null, status: flow.status ?? null, journey_type: flow.journey_type || 'normal',
      custom_segment_id: toNum(flow.custom_segment_id), segment_id: toNum(flow.segment_id),
      created_at: flow.created_at ?? null, updated_at: flow.updated_at ?? null, scheduled_start_at: flow.scheduled_start_at ?? null,
      nodes: (toJson(flow.nodes) as unknown[] | null) || [], edges: (toJson(flow.edges) as unknown[] | null) || [],
    },
    summary: stats.find(s => s.node_id === '__ALL__') || null,
    nodes: stats.filter(s => s.node_id !== '__ALL__'),
    flowRow: flow,
  };
}

const getJourney = (ref: ManifestRef): Promise<ArchivedJourneyView> => memo(`journey:${ref.journeyId}:${ref.month}`, () => loadJourney(ref));

/** Every archived journey, loaded with bounded parallel S3 reads (each one memoised). */
async function allJourneys(): Promise<ArchivedJourneyView[]> {
  const refs = await memo('manifests', listManifests);
  const journeys: ArchivedJourneyView[] = [];
  for (let i = 0; i < refs.length; i += 8) {
    journeys.push(...await Promise.all(refs.slice(i, i + 8).map(getJourney)));
  }
  return journeys;
}
const tableRows = (): Promise<ArchiveTableRow[]> => memo('table-rows', async () => (await allJourneys()).map(archiveTableRow));

/** Ids of every archived journey (from the cached manifest list — one S3 listing, no journey files read). */
export async function archivedJourneyIds(): Promise<number[]> {
  const refs = await memo('manifests', listManifests);
  return [...new Set(refs.map(r => r.journeyId))].sort((a, b) => a - b);
}

/**
 * The archived journey_flows row of each given journey, typed like the live table (JSON parsed,
 * numbers, ISO timestamps), so the Journeys list can show a journey that is no longer in the
 * database. When a journey was archived more than once, its newest copy is used.
 */
export async function archivedFlowRows(ids: number[]): Promise<Array<Record<string, unknown>>> {
  const want = new Set(ids);
  const latest = new Map<number, ManifestRef>();
  for (const r of await memo('manifests', listManifests)) {
    if (!want.has(r.journeyId)) continue;
    const prev = latest.get(r.journeyId);
    if (!prev || r.month > prev.month) latest.set(r.journeyId, r);
  }
  const refs = [...latest.values()];
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < refs.length; i += 8) {
    out.push(...await Promise.all(refs.slice(i, i + 8).map(ref => memo(`flowrow:${ref.journeyId}:${ref.month}`, async () => {
      const j = await getJourney(ref);
      const cols = await getObject(`${j.dir}_columns.csv`).catch(() => '');
      const row = typedRow(j.flowRow, columnTypes(parseCsv(cols), 'journey_flows'));
      // The list query reads nodes as a JSON array: never hand it text or a non-array.
      for (const k of ['nodes', 'edges']) {
        const v = typeof row[k] === 'string' ? toJson(row[k]) : row[k];
        row[k] = Array.isArray(v) ? v : [];
      }
      return row;
    }))));
  }
  return out;
}

/** An archived gzipped CSV as a stream of records (never fully in memory). */
async function streamCsv(key: string) {
  const out = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  if (!out.Body) throw new Error(`${key}: empty S3 object`);
  // pipe() does not forward errors: without this, a download that breaks midway leaves the
  // gunzip stream (and whoever reads it) waiting for data that never comes.
  const body = out.Body as Readable;
  const gunzip = zlib.createGunzip();
  body.on('error', err => gunzip.destroy(err));
  return csvRecords(body.pipe(gunzip));
}

// Per-day step numbers, worked out once per journey from its archived send log (archives never
// change, so kept until the process restarts; capped so a long session can't grow it without end).
const DAY_STATS_MAX = 20;
const dayStatsCache = new Map<string, Promise<DayStats>>();
function getDayStats(j: ArchivedJourneyView): Promise<DayStats> {
  const key = `${j.journey_id}:${j.completed_month}`;
  const hit = dayStatsCache.get(key);
  if (hit) return hit;
  const tables = j.manifest.tables || {};
  const p = (async () => {
    const email = await streamCsv(`${j.dir}email_send_log.csv.gz`);
    const unsub = Object.hasOwn(tables, 'unsubscribe_log') ? await streamCsv(`${j.dir}unsubscribe_log.csv.gz`) : null;
    return archiveDayStats(email, unsub, parseInt(process.env.BOT_ENGAGEMENT_WINDOW_SEC || '15', 10));
  })();
  p.catch(() => dayStatsCache.delete(key));                    // a failed read is retried next time
  dayStatsCache.set(key, p);
  if (dayStatsCache.size > DAY_STATS_MAX) dayStatsCache.delete(dayStatsCache.keys().next().value as string);
  return p;
}

const getTemplatesDoc = (j: ArchivedJourneyView): Promise<TemplatesDoc | null> => memo(`templates:${j.journey_id}:${j.completed_month}`,
  () => getObject(`${j.dir}email_templates.json.gz`).then(t => JSON.parse(t) as TemplatesDoc).catch(() => null));

/** Rows archived for a table (0 when the table is not in this archive). */
const archivedRows = (j: ArchivedJourneyView, t: string) => Number((j.manifest.tables?.[t] as { rows?: unknown } | undefined)?.rows) || 0;
const smallCsv = (j: ArchivedJourneyView, t: string) => (archivedRows(j, t) ? getObject(`${j.dir}${t}.csv.gz`).catch(() => '') : Promise.resolve(''));

/** The live detail page's GET /journeys/:id + /campaign-analytics, rebuilt from the archive's small files. */
const getArchiveDetail = (j: ArchivedJourneyView) => memo(`detail:${j.journey_id}:${j.completed_month}`, async () => {
  const [colsText, segText, unsubText, rankingText, skipText, waText, broadcastText, templates, conversions] = await Promise.all([
    getObject(`${j.dir}_columns.csv`).catch(() => ''),
    smallCsv(j, 'custom_segments'), smallCsv(j, 'unsubscribe_log'), smallCsv(j, 'journey_node_rankings'), smallCsv(j, 'journey_skip_log'),
    // WhatsApp steps: the send log + ChatHead counters give the step numbers, as on the live page.
    smallCsv(j, 'whatsapp_send_log'), smallCsv(j, 'chathead_broadcasts'),
    getTemplatesDoc(j),
    // "Booked after this email" per step, as computed when archived (booking tables aren't archived).
    j.manifest.extras?.node_conversions
      ? getObject(`${j.dir}node_conversions.json.gz`).then(t => (JSON.parse(t) as { nodes?: Record<string, { converted?: number }> }).nodes ?? null).catch(() => null)
      : Promise.resolve(null),
  ]);
  const flow = typedRow(j.flowRow, columnTypes(parseCsv(colsText), 'journey_flows'));
  const stats: Stat[] = [...(j.summary ? [j.summary] : []), ...j.nodes];
  const segment = parseCsv(segText)[0];
  return {
    detail: archiveDetail({ flow, stats, unsubRows: parseCsv(unsubText), customSegmentName: segment?.name ?? null, rankingRows: parseCsv(rankingText) }),
    campaign: archiveCampaign({
      flow, stats, botWindowSec: parseInt(process.env.BOT_ENGAGEMENT_WINDOW_SEC || '15', 10),
      whatsappByNode: archiveWhatsAppByNode(parseCsv(waText), parseCsv(broadcastText)),
    }),
    templates: templates?.templates || {},
    nodeConversions: conversions,
    skipRows: parseCsv(skipText),
    gaps: archiveGaps(j.manifest.tables || {}, j.manifest.extras as Record<string, unknown> | undefined),
    flow,
  };
});

// The heavy parts (timeline / not-sent from journey_events, the people list from journey_entries)
// stream the big archived CSVs once per journey and stay in memory; capped low because a big
// journey's people index is ~50-100 MB.
const HEAVY_MAX = 2;
const HEAVY_TIMEOUT_MS = 10 * 60 * 1000;
function capped<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit;
  // A load that fails or runs past the limit is dropped from the cache, so the next request retries.
  let timer: NodeJS.Timeout | undefined;
  const p = Promise.race([
    load(),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Reading this journey from the archive took too long — try again')), HEAVY_TIMEOUT_MS); timer.unref(); }),
  ]).finally(() => clearTimeout(timer));
  p.catch(() => { if (cache.get(key) === p) cache.delete(key); });
  cache.set(key, p);
  if (cache.size > HEAVY_MAX) cache.delete(cache.keys().next().value as string);
  return p;
}
const activityCache = new Map<string, Promise<Awaited<ReturnType<typeof archiveActivity>>>>();
const entriesCache = new Map<string, Promise<EntriesIndex>>();
const getActivity = (j: ArchivedJourneyView) => capped(activityCache, `${j.journey_id}:${j.completed_month}`, async () => {
  const [{ flow, skipRows }, { default: JourneyService }] = await Promise.all([getArchiveDetail(j), import('../services/JourneyService.js')]);
  const events = await streamCsv(`${j.dir}journey_events.csv.gz`);
  return archiveActivity({ events, flow, skipRows, calcNextFireAt: (node, from) => JourneyService.calculateNextFireAt(node as never, from) as Date | null });
});
const getEntriesIndex = (j: ArchivedJourneyView) => capped(entriesCache, `${j.journey_id}:${j.completed_month}`, async () => {
  const tables = j.manifest.tables || {};
  const expected = Number((tables.journey_entries as { rows?: unknown } | undefined)?.rows) || 0;
  const entries = await streamCsv(`${j.dir}journey_entries.csv.gz`);
  // Contact details, best first: the contact snapshot; then each channel's send log. The (big)
  // email log is only read when there is no snapshot — the snapshot already has every email.
  const open = (t: string): ContactSource => () => streamCsv(`${j.dir}${t}.csv.gz`);
  const sources: ContactSource[] = [];
  const hasContacts = Object.hasOwn(tables, 'journey_contacts');
  if (hasContacts) sources.push(open('journey_contacts'));
  if (!hasContacts && archivedRows(j, 'email_send_log')) sources.push(open('email_send_log'));
  for (const t of ['whatsapp_send_log', 'sms_send_log']) if (archivedRows(j, t)) sources.push(open(t));
  return archiveEntriesIndex(entries, sources, expected);
});

async function findRef(journeyId: number): Promise<ManifestRef | null> {
  const refs = await memo('manifests', listManifests);
  // Latest archive wins if a journey were ever archived twice.
  return refs.filter(r => r.journeyId === journeyId).sort((a, b) => b.month.localeCompare(a.month))[0] || null;
}

// ── Manual archive export (admin) — gated by the EXPORT flag, independent of the view flag ──
// POST /export/run?dryRun=1        → preview: which journeys the next run would copy (waits for the answer)
// POST /export/run                 → start a run now in the background (same rules/limits as the cron)
// POST /export/:id[?dryRun=1]      → archive one journey now (if it qualifies)
async function startExport(req: Request, res: Response, opts: ArchiveRunOptions): Promise<unknown> {
  const { archiveConfig, runJourneyArchive, isArchiveRunning } = await import('../services/JourneyArchiveService.js');
  if (!archiveConfig().enabled) return res.status(404).json({ success: false, error: 'Journey archive export is disabled (JOURNEY_ARCHIVE_EXPORT_ENABLED)' });
  if (isArchiveRunning()) return res.status(409).json({ success: false, error: 'An archive run is already in progress' });
  const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
  console.log(`[journey-archive] manual ${dryRun ? 'dry run' : 'run'} by ${req.user?.email || req.user?.userId || '?'}`, opts);
  if (dryRun) return res.json({ success: true, data: await runJourneyArchive({ ...opts, dryRun: true }) });
  runJourneyArchive({ ...opts, dryRun: false }).then(() => cache.clear())
    .catch((err: Error) => console.error('[journey-archive] manual run failed:', err.message));
  return res.status(202).json({ success: true, data: { started: true } });
}
router.post('/export/run', requireRole('admin'), (req, res, next) => startExport(req, res, {}).catch(next));
router.post('/export/:id', requireRole('admin'), (req, res, next) =>
  startExport(req, res, { journeyId: parseInt(String(req.params.id)), maxPerRun: 1 }).catch(next));

router.use((_req, res, next) => {
  if (!ENABLED()) return res.status(404).json({ success: false, error: 'Journey archive view is disabled (ARCHIVE_VIEW_ENABLED)' });
  next();
});

// List of archived journeys with their journey-level stats row.
router.get('/', async (req, res, next) => {
  try {
    if (req.query.fresh) cache.clear();
    const journeys = await allJourneys();
    res.json({
      success: true,
      data: journeys
        .map(({ flow, nodes: _n, dir: _d, flowRow: _r, ...j }) => ({ ...j, name: flow.name, status: flow.status, journey_type: flow.journey_type }))
        .sort((a, b) => b.completed_month.localeCompare(a.completed_month) || b.journey_id - a.journey_id),
    });
  } catch (err) { next(err); }
});

// Ids of every archived journey (from the cached manifest list — no journey files read). The
// Journeys list uses it to mark completed journeys that have an archive copy.
router.get('/ids', async (_req, res, next) => {
  try {
    res.json({ success: true, data: await archivedJourneyIds() });
  } catch (err) { next(err); }
});

// Performance-style table: ?search, ?type (fixed|continuous), ?month (YYYY-MM), ?sort, ?dir, ?page,
// ?limit → one page, the total, totals over every match (the "At a glance" tiles) and all months.
router.get('/table', async (req, res, next) => {
  try {
    if (req.query.fresh) cache.clear();
    const rows = await tableRows();
    const refs = await memo('manifests', listManifests);
    const lastArchived = rows.reduce<string | null>((m, r) => (r.archived_at && (!m || r.archived_at > m) ? r.archived_at : m), null);
    res.json({ success: true, data: { ...archiveTablePage(rows, req.query as ArchiveTableQuery), meta: { archived: refs.length, last_archived_at: lastArchived } } });
  } catch (err) { next(err); }
});

// Every archived journey matching the same filters and sort, as one CSV.
router.get('/table.csv', async (req, res, next) => {
  try {
    const q = req.query as ArchiveTableQuery;
    const { rows } = sortArchiveRows(filterArchiveRows(await tableRows(), q), q);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="journey-archive-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(archiveTableCsv(rows));
  } catch (err) { next(err); }
});

// One journey's step rows, like /journeys/analytics/:id/nodes: all-time (its archived
// journey_node_stats) or, with ?date=YYYY-MM-DD, only the steps that sent that Dubai day — worked
// out from the archived send log (the first request for a journey reads it from S3).
router.get('/:id/nodes', async (req, res, next) => {
  try {
    const ref = await findRef(parseInt(req.params.id));
    if (!ref) return res.status(404).json({ success: false, error: 'Journey not found in archive' });
    const j = await getJourney(ref);
    const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : null;
    const stats = date ? ((await getDayStats(j)).get(date) || []) : j.nodes;
    res.json({ success: true, data: archiveNodeRows(j.flow.nodes, j.flow.edges, stats) });
  } catch (err) { next(err); }
});

// ── The journey detail page, from the archive (Journey Archive → /journeys/archive/:id) ──
// Each returns the same shape as the live endpoint it stands in for, so the same screen renders.

const refOr404 = async (req: Request, res: Response) => {
  const ref = await findRef(parseInt(String(req.params.id)));
  if (!ref) { res.status(404).json({ success: false, error: 'Journey not found in archive' }); return null; }
  return getJourney(ref);
};

// GET /journeys/:id + /campaign-analytics + the archived email templates (small files only).
router.get('/:id/detail', async (req, res, next) => {
  try {
    const j = await refOr404(req, res);
    if (!j) return;
    const { detail, campaign, templates, nodeConversions, gaps } = await getArchiveDetail(j);
    res.json({ success: true, data: { detail, campaign, templates, nodeConversions, archived_at: j.manifest.exported_at ?? null, missing: gaps } });
    // Start reading the people list now, so it is usually ready by the time People is opened.
    getEntriesIndex(j).catch(err => console.warn(`[journey-archive] people list for #${j.journey_id} failed: ${(err as Error).message}`));
  } catch (err) { next(err); }
});

// GET /journeys/:id/timeline + /not-sent — reads the archived journey_events once per journey.
router.get('/:id/activity', async (req, res, next) => {
  try {
    const j = await refOr404(req, res);
    if (!j) return;
    res.json({ success: true, data: await getActivity(j) });
  } catch (err) { next(err); }
});

// GET /journeys/:id/entries — the people list; same params (page, limit, status, q).
router.get('/:id/entries', async (req, res, next) => {
  try {
    const j = await refOr404(req, res);
    if (!j) return;
    const ix = await getEntriesIndex(j);
    const q = req.query as Record<string, string | undefined>;
    res.json(archiveEntriesPage(ix, {
      page: parseInt(q.page || '') || 1, limit: Math.min(200, parseInt(q.limit || '') || 50), status: q.status || undefined, q: q.q || undefined,
    }));
  } catch (err) { next(err); }
});

// One archived journey: flow (nodes/edges), manifest, journey + per-node stats.
router.get('/:id', async (req, res, next) => {
  try {
    const ref = await findRef(parseInt(req.params.id));
    if (!ref) return res.status(404).json({ success: false, error: 'Journey not found in archive' });
    const { dir: _d, flowRow: _r, ...j } = await getJourney(ref);
    res.json({ success: true, data: { ...j, has_templates: !!j.manifest?.extras?.email_templates } });
  } catch (err) { next(err); }
});

// The email one node sent: its template (subject + HTML, as archived), the frozen rendered email
// when the journey had one, and the subjects actually sent with counts and send dates.
router.get('/:id/nodes/:nodeId/email', async (req, res, next) => {
  try {
    const ref = await findRef(parseInt(req.params.id));
    if (!ref) return res.status(404).json({ success: false, error: 'Journey not found in archive' });
    const j = await getJourney(ref);
    const doc = await memo(`templates:${ref.journeyId}:${ref.month}`,
      () => getObject(`${j.dir}email_templates.json.gz`).then(t => JSON.parse(t) as TemplatesDoc).catch(() => null));
    if (!doc) return res.status(404).json({ success: false, error: 'Email templates are not archived for this journey yet' });
    const node = doc.nodes?.[req.params.nodeId];
    if (!node) return res.status(404).json({ success: false, error: 'Not an email node of this journey' });
    const template = node.template_id ? doc.templates?.[String(node.template_id)] || null : null;
    res.json({ success: true, data: { node_id: req.params.nodeId, ...node, template, archived_at: doc.exported_at } });
  } catch (err) { next(err); }
});

// What a WhatsApp / SMS / RCS step sent (template, a sent preview, counts and send dates), from
// channel_messages.json.gz — the non-email counterpart of /nodes/:nodeId/email.
router.get('/:id/nodes/:nodeId/message', async (req, res, next) => {
  try {
    const ref = await findRef(parseInt(req.params.id));
    if (!ref) return res.status(404).json({ success: false, error: 'Journey not found in archive' });
    const j = await getJourney(ref);
    const doc = await memo(`channel-messages:${ref.journeyId}:${ref.month}`,
      () => getObject(`${j.dir}channel_messages.json.gz`).then(t => JSON.parse(t) as { exported_at?: string; nodes?: Record<string, unknown> }).catch(() => null));
    if (!doc) return res.status(404).json({ success: false, error: 'Messages for this journey are not archived yet (added by the nightly back-fill)' });
    const node = doc.nodes?.[req.params.nodeId];
    if (!node) return res.status(404).json({ success: false, error: 'Not a WhatsApp, SMS or RCS step of this journey' });
    res.json({ success: true, data: { node_id: req.params.nodeId, ...node, archived_at: doc.exported_at ?? null } });
  } catch (err) { next(err); }
});

// Short-lived signed link to download one archived table (gzipped CSV) straight from S3.
router.get('/:id/download/:table', async (req, res, next) => {
  try {
    const ref = await findRef(parseInt(req.params.id));
    if (!ref) return res.status(404).json({ success: false, error: 'Journey not found in archive' });
    const j = await getJourney(ref);
    if (!Object.hasOwn(j.manifest.tables || {}, req.params.table)) {
      return res.status(400).json({ success: false, error: 'Unknown archived table' });
    }
    const url = await getSignedUrl(s3(), new GetObjectCommand({
      Bucket: BUCKET, Key: `${j.dir}${req.params.table}.csv.gz`,
      ResponseContentDisposition: `attachment; filename="journey-${j.journey_id}-${req.params.table}.csv.gz"`,
    }), { expiresIn: DOWNLOAD_TTL });
    console.log(`[journey-archive] download link journey=${j.journey_id} table=${req.params.table} user=${req.user?.email || req.user?.userId || '?'}`);
    res.json({ success: true, data: { url, expires_in: DOWNLOAD_TTL } });
  } catch (err) { next(err); }
});

export { parseCsv };
export default router;
