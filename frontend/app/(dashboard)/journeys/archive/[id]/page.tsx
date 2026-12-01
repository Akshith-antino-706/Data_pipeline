'use client';

/**
 * /journeys/archive/<id> — the journey detail screen (/journeys/<id>) rebuilt from the S3 archive.
 *
 * Same component as the live page (JourneyDetailOverview), read-only, fed by
 * /api/v3/journey-archive/:id/{detail,activity,entries}, which return the same shapes as the
 * live endpoints — so this screen shows what the live page will still be able to show once the
 * journey's rows are removed from the database. The Advanced tab compares every number with the
 * live page side by side ("Compare with live data") to check nothing is lost before deleting.
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { Archive, ChevronDown, Eye, ExternalLink, GitCompare, Loader2 } from 'lucide-react';
import {
  getArchivedJourneyDetail, getArchivedJourneyActivity, getArchivedJourneyEntries,
  getJourney, getJourneyCampaignAnalytics, getJourneyNotSent, getJourneyEntries, getJourneyTimeline,
} from '@/lib/api';
import { Button, Card, ErrorState, Skeleton } from '@/components/ui';
import type { JourneyDetail, JourneyEntry, JourneyNode, TimelineItem, ContentTemplate, CampaignData } from '@/types/f1Journeys';
import type { JourneyNotSent } from '@/types/api';
import { JourneyDetailOverview, isDetailSection } from '../../JourneyDetail';
import StepStatsCard, { stepMetrics } from '../../StepStatsCard';
import { FlowCanvasFrame, FlowConnector, FlowNodeHeader, NODE_COLORS } from '../../FlowCanvas';
import type { StepPeople } from '../../FlowCanvas';
import type { DetailSection } from '../../JourneyDetail';
import ArchivedEmailModal from '../ArchivedEmailModal';
import ArchivedMessageModal from '../ArchivedMessageModal';

interface ArchiveDetailResponse {
  data?: {
    detail: JourneyDetail; campaign: CampaignData;
    templates: Record<string, { id: number | string; name?: string; subject?: string | null }>;
    /** "Booked after this email" per step, as computed when the journey was archived (null: not in this archive yet). */
    nodeConversions?: Record<string, { converted?: number }> | null;
    archived_at: string | null; missing: string[];
  };
}
interface ActivityResponse { data?: { timeline: { timeline: TimelineItem[] }; notSent: JourneyNotSent } }
interface EntriesResponse { data?: JourneyEntry[]; total?: number }

const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
const fmtDate = (ts: string | null | undefined) => (ts ? new Date(ts).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Dubai' }) : '—');

/** Per-step chart numbers — the same fallbacks the live page uses (journeys/page.tsx nodeChartData). */
function stepNumbers(nodes: JourneyNode[], detail: JourneyDetail, c: CampaignData | null) {
  const sentEvents: Record<string, number> = {};
  for (const a of detail.nodeAnalytics || []) if (a.event_type === 'action_sent') sentEvents[a.node_id] = Number(a.event_count) || 0;
  const camp: Record<string, { sent: number }> = {};
  for (const r of c?.campaigns || []) if (r.journey_node_id) camp[r.journey_node_id] = { sent: Number(r.sent_count) || 0 };
  const out = { sent: {} as Record<string, number>, delivered: {} as Record<string, number>, opened: {} as Record<string, number>, clicked: {} as Record<string, number> };
  for (const n of nodes.filter(x => x.type === 'action')) {
    // WhatsApp steps read whatsapp_by_node; email / SMS / RCS the email-based maps — as live.
    const wa = String(n.data?.channel || '').toLowerCase() === 'whatsapp' ? (c?.whatsapp_by_node?.[n.id] || {}) : null;
    out.sent[n.id] = wa ? (wa.sent || 0) : (sentEvents[n.id] || camp[n.id]?.sent || 0);
    out.delivered[n.id] = wa ? (wa.delivered || 0) : (c?.delivered_by_node?.[n.id] ?? 0);
    out.opened[n.id] = wa ? (wa.opened || 0) : (c?.opens?.[n.id] ?? 0);
    out.clicked[n.id] = wa ? (wa.clicked || 0) : (c?.gtm_clicks?.[n.id] ?? 0);
  }
  return out;
}

// ── Compare with the live page ─────────────────────────────────────────

interface Side { detail: JourneyDetail | null; campaign: CampaignData | null; notSent: JourneyNotSent | null; timeline: TimelineItem[] | null; people: number | null }
type Cell = string | number | null;

function compareRows(nodes: JourneyNode[], live: Side, arch: Side): Array<{ group: string; label: string; live: Cell; archive: Cell }> {
  const rows: Array<{ group: string; label: string; live: Cell; archive: Cell }> = [];
  const add = (group: string, label: string, l: Cell, a: Cell) => rows.push({ group, label, live: l, archive: a });
  const d = (s: Side) => s.detail;
  add('Journey', 'Name', d(live)?.name ?? null, d(arch)?.name ?? null);
  add('Journey', 'Status', d(live)?.status ?? null, d(arch)?.status ?? null);
  add('Journey', 'Type', d(live)?.journey_type ?? null, d(arch)?.journey_type ?? null);
  add('Journey', 'Scheduled start', d(live)?.scheduled_start_at ?? null, d(arch)?.scheduled_start_at ?? null);
  add('Journey', 'Steps', d(live)?.nodes?.length ?? null, d(arch)?.nodes?.length ?? null);
  for (const k of ['total_entries', 'active', 'completed', 'exited_booked', 'exited_unsubscribed', 'pre_existing_unsub', 'unsubscribed_from_journey'] as const) {
    add('People', k.replace(/_/g, ' '), num(d(live)?.entryStats?.[k]), num(d(arch)?.entryStats?.[k]));
  }
  add('People', 'People list total', live.people, arch.people);
  const tl = (s: Side) => Object.fromEntries((s.timeline || []).map(t => [t.nodeId, t as TimelineItem & { completedAt?: string; entryCount?: number }]));
  const lt = tl(live), at = tl(arch);
  for (const n of nodes) {
    const g = `Step · ${(n.data?.label as string) || n.id}`;
    if (n.type === 'action') {
      const ls = stepNumbers(nodes, d(live) || ({} as JourneyDetail), live.campaign), as = stepNumbers(nodes, d(arch) || ({} as JourneyDetail), arch.campaign);
      for (const k of ['sent', 'delivered', 'opened', 'clicked'] as const) add(g, k, ls[k][n.id] ?? null, as[k][n.id] ?? null);
      add(g, 'human opened', live.campaign?.human_opens?.[n.id] ?? null, arch.campaign?.human_opens?.[n.id] ?? null);
      add(g, 'human clicked', live.campaign?.human_clicks?.[n.id] ?? null, arch.campaign?.human_clicks?.[n.id] ?? null);
      add(g, 'bounced', live.campaign?.bounced_by_node?.[n.id] ?? null, arch.campaign?.bounced_by_node?.[n.id] ?? null);
      if (String(n.data?.channel || '').toLowerCase() === 'whatsapp') {
        add(g, 'WhatsApp failed', live.campaign?.whatsapp_by_node?.[n.id]?.failed ?? 0, arch.campaign?.whatsapp_by_node?.[n.id]?.failed ?? 0);
      }
      add(g, 'not sent', live.notSent?.byNode?.[n.id]?.total ?? 0, arch.notSent?.byNode?.[n.id]?.total ?? 0);
      add(g, 'unsubscribed', d(live)?.nodeUnsubCounts?.[n.id] ?? 0, d(arch)?.nodeUnsubCounts?.[n.id] ?? 0);
    }
    add(g, 'status', d(live)?.node_statuses?.[n.id] ?? null, d(arch)?.node_statuses?.[n.id] ?? null);
    add(g, 'first send (timeline)', lt[n.id]?.triggeredAt ?? null, at[n.id]?.triggeredAt ?? null);
    add(g, 'last send (timeline)', lt[n.id]?.completedAt ?? null, at[n.id]?.completedAt ?? null);
    add(g, 'people reached (timeline)', lt[n.id]?.entryCount ?? null, at[n.id]?.entryCount ?? null);
  }
  add('Not sent', 'Total', live.notSent?.total ?? null, arch.notSent?.total ?? null);
  const reasons = new Set([...Object.keys(live.notSent?.byReason || {}), ...Object.keys(arch.notSent?.byReason || {})]);
  for (const r of reasons) add('Not sent', r, live.notSent?.byReason?.[r] ?? 0, arch.notSent?.byReason?.[r] ?? 0);
  return rows;
}

function ComparePanel({ id, nodes, archive }: { id: string; nodes: JourneyNode[]; archive: Side }) {
  const [state, setState] = useState<{ loading: boolean; live?: Side; error?: string }>({ loading: false });
  const run = async () => {
    setState({ loading: true });
    try {
      const [d, c, ns, tl, ppl] = await Promise.all([
        getJourney(id) as Promise<{ data?: JourneyDetail }>,
        (getJourneyCampaignAnalytics(id) as Promise<{ data?: CampaignData }>).catch(() => ({ data: undefined })),
        getJourneyNotSent(id).catch(() => ({ data: undefined })),
        (getJourneyTimeline(id) as Promise<{ data?: { timeline?: TimelineItem[] } }>).catch(() => ({ data: undefined })),
        (getJourneyEntries(id, { page: 1, limit: 1 }) as Promise<EntriesResponse>).catch(() => ({ total: undefined })),
      ]);
      setState({ loading: false, live: { detail: d?.data ?? null, campaign: c?.data ?? null, notSent: ns?.data ?? null, timeline: tl?.data?.timeline ?? null, people: ppl?.total ?? null } });
    } catch (e) { setState({ loading: false, error: (e as Error).message }); }
  };
  const rows = state.live ? compareRows(nodes, state.live, archive) : [];
  const same = (a: Cell, b: Cell) => String(a ?? '—') === String(b ?? '—');
  const diffs = rows.filter(r => !same(r.live, r.archive)).length;
  const th: CSSProperties = { textAlign: 'left', padding: '8px 10px', borderBottom: '1px solid var(--border)', fontSize: 12, whiteSpace: 'nowrap' };
  const td: CSSProperties = { padding: '7px 10px', borderBottom: '1px solid var(--border)', fontSize: 13, fontVariantNumeric: 'tabular-nums' };
  return (
    <Card title="Compare with the live page" actions={<Button size="sm" variant="primary" onClick={run} disabled={state.loading}>
      {state.loading ? <Loader2 size={14} className="spin" /> : <GitCompare size={14} />} {state.live ? 'Compare again' : 'Compare with live data'}</Button>}>
      <p style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--text-tertiary)' }}>
        Loads the same numbers from the live database (what /journeys/{id} shows today) and lists them next to this archive copy.
        Only possible while the journey&apos;s rows are still in the database.
      </p>
      {state.error && <p role="alert" style={{ color: '#ef4444' }}>{state.error}</p>}
      {state.live && (
        <>
          <p data-testid="compare-summary" style={{ margin: '0 0 10px', fontWeight: 600, color: diffs ? '#d97706' : '#16a34a' }}>
            {diffs ? `${diffs} of ${rows.length} values differ` : `All ${rows.length} values match`}
          </p>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }} aria-label="Live vs archive">
              <thead><tr><th style={th}>What</th><th style={{ ...th, textAlign: 'right' }}>Live (database)</th><th style={{ ...th, textAlign: 'right' }}>Archive (S3)</th><th style={th}>Match</th></tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <Fragment key={i}>
                    {(i === 0 || rows[i - 1].group !== r.group) && <tr><td colSpan={4} style={{ ...td, fontWeight: 700, background: 'var(--bg-secondary)' }}>{r.group}</td></tr>}
                    <tr>
                      <td style={td}>{r.label}</td>
                      <td style={{ ...td, textAlign: 'right' }}>{r.live ?? '—'}</td>
                      <td style={{ ...td, textAlign: 'right' }}>{r.archive ?? '—'}</td>
                      <td style={{ ...td, color: same(r.live, r.archive) ? '#16a34a' : '#d97706', fontWeight: 600 }}>{same(r.live, r.archive) ? 'Same' : 'Different'}</td>
                    </tr>
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  );
}

// ── Page ───────────────────────────────────────────────────────────────

export default function ArchivedJourneyPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [res, setRes] = useState<{ loading: boolean; data?: NonNullable<ArchiveDetailResponse['data']>; error?: string }>({ loading: true });
  const [activity, setActivity] = useState<{ timeline: TimelineItem[] | null; notSent: JourneyNotSent | null | undefined }>({ timeline: null, notSent: undefined });
  // The tab lives in the URL like the live page: /journeys/archive/<id>?tab=overview|people|advanced,
  // no ?tab for Flow. Read after mount (window is not there during the server render).
  // The page shows a skeleton until the archive answers, so reading the URL here can't cause a
  // server/client markup mismatch.
  const [section, setSection] = useState<DetailSection>(() => {
    const tab = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('tab');
    return isDetailSection(tab) ? tab : 'flow';
  });
  const [people, setPeople] = useState<{ rows: JourneyEntry[]; total: number; page: number; status: string; q: string; loading: boolean; error: boolean }>(
    () => ({ rows: [], total: 0, page: 1, status: '', q: '', loading: section === 'people', error: false }));
  const [preview, setPreview] = useState<JourneyNode | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (getArchivedJourneyDetail(id) as Promise<ArchiveDetailResponse>)
      .then(r => { if (live) setRes({ loading: false, data: r.data }); })
      .catch((e: Error) => { if (live) setRes({ loading: false, error: e.message }); });
    (getArchivedJourneyActivity(id) as Promise<ActivityResponse>)
      .then(r => { if (live) setActivity({ timeline: r.data?.timeline?.timeline ?? null, notSent: r.data?.notSent ?? null }); })
      .catch(() => { if (live) setActivity({ timeline: null, notSent: null }); });
    // Opened straight on ?tab=people: the people list loads with the page (its loading flag starts true).
    if (new URLSearchParams(window.location.search).get('tab') === 'people') {
      (getArchivedJourneyEntries(id, { page: 1, limit: 50 }) as Promise<EntriesResponse>)
        .then(r => { if (live) setPeople(p => ({ ...p, rows: r.data || [], total: r.total || 0, loading: false, error: false })); })
        .catch(() => { if (live) setPeople(p => ({ ...p, rows: [], loading: false, error: true })); });
    }
    return () => { live = false; };
  }, [id]);

  const fetchPeople = useCallback(async (page: number, status: string, q: string) => {
    try {
      const params: Record<string, string | number> = { page, limit: 50 };
      if (status) params.status = status;
      if (q.trim()) params.q = q.trim();
      const r = await getArchivedJourneyEntries(id, params) as EntriesResponse;
      setPeople({ rows: r.data || [], total: r.total || 0, page, status, q, loading: false, error: false });
    } catch { setPeople(p => ({ ...p, rows: [], loading: false, error: true })); }
  }, [id]);
  const loadPeople = useCallback(async (page = 1, status = '', q = '') => {
    setPeople(p => ({ ...p, loading: true, error: false, status, q }));
    await fetchPeople(page, status, q);
  }, [fetchPeople]);

  // Switch tab and mirror it in the URL (?tab=…, none for Flow) without a navigation — as live.
  const changeSection = (s: DetailSection) => {
    setSection(s);
    const url = `${window.location.pathname}${s === 'flow' ? '' : `?tab=${s}`}`;
    if (`${window.location.pathname}${window.location.search}` !== url) window.history.replaceState(window.history.state, '', url);
    if (s === 'people' && people.rows.length === 0 && !people.loading) void loadPeople();
  };

  const d = res.data;
  const nodes = useMemo(() => (Array.isArray(d?.detail?.nodes) ? d.detail.nodes : []), [d]);
  const chart = useMemo(() => (d ? stepNumbers(nodes, d.detail, d.campaign) : null), [d, nodes]);
  const getNodeTemplate = useCallback((node: JourneyNode): ContentTemplate | null => {
    const channel = String(node?.data?.channel || 'email').toLowerCase();
    if (channel !== 'email') {
      const d = node?.data || {};
      const id = (d.waTemplateId ?? d.whatsappTemplateId ?? d.smsTemplateId ?? d.rcsTemplateCode ?? d.templateId) as string | number | undefined;
      const name = (d.waTemplateName ?? d.rcsTemplateName) as string | undefined;
      return id != null || name ? { id: id ?? name ?? '', name: name || `Template #${id}`, channel } : null;
    }
    const tid = node?.data?.emailTemplateId ?? node?.data?.templateId;
    const t = tid != null ? d?.templates?.[String(tid)] : undefined;
    return t ? { id: t.id, name: t.name, subject: t.subject ?? undefined, channel: 'email' } : (tid != null ? { id: tid as string, name: `Template #${tid}` } : null);
  }, [d]);

  if (res.loading) return <div style={{ padding: 24 }}><Skeleton height={56} /><div style={{ height: 12 }} /><Skeleton height={320} /></div>;
  if (res.error || !d) {
    return <div style={{ padding: 24 }}><ErrorState title="Couldn't load this journey from the archive" details={res.error || 'Not found'}
      action={<Button size="sm" onClick={() => router.push('/journeys/archive')}>Back to the archive</Button>} /></div>;
  }

  const channels = [...new Set(nodes.map(n => String(n.data?.channel || '').toLowerCase()).filter(Boolean))];
  const firstSendAt = (d.campaign.campaigns || []).reduce<string | null>((m, c) => (c.started_at && (!m || c.started_at < m) ? c.started_at : m), null);
  const archiveSide: Side = { detail: d.detail, campaign: d.campaign, notSent: activity.notSent ?? null, timeline: activity.timeline, people: people.total || num(d.detail.entryStats?.total_entries) };

  const notice = (
    <div role="note" style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '10px 14px', margin: '8px 0 12px', borderRadius: 8, background: 'rgba(139,92,246,0.10)', fontSize: 13 }}>
      <Archive size={16} color="#8b5cf6" style={{ flex: 'none', marginTop: 2 }} />
      <span>
        <b>Archive copy.</b> Everything on this screen is read from the S3 archive (archived {fmtDate(d.archived_at)}), not the live database.
        {' '}{d.missing.length
          ? <>Not in this archive yet: {d.missing.join(', ')} (the nightly back-fill adds them).</>
          : <>Every part of this journey is in the archive, for every channel.</>}
        {' '}Use <b>Advanced → Compare with live data</b> to check every number against <Link href={`/journeys/${id}`}>/journeys/{id}</Link>.
        {section === 'people' && people.loading && (
          <span role="status" style={{ display: 'block', marginTop: 6 }}>
            <Loader2 size={13} className="spin" style={{ verticalAlign: -2, marginRight: 6 }} />
            Reading the people list from the archive. The first time for a journey this can take a minute or two; after that it is instant.
          </span>
        )}
      </span>
    </div>
  );

  // Flow tab: every step in order; send steps carry the same number cards as the live Flow tab
  // (StepStatsCard + stepMetrics), read from the archive.
  const eventsByNode: Record<string, Record<string, number>> = {};
  for (const a of d.detail.nodeAnalytics || []) (eventsByNode[a.node_id] ||= {})[a.event_type] = Number(a.event_count) || 0;
  const reachedByNode: Record<string, number> = {};
  for (const r of d.detail.nodeEntryCounts || []) reachedByNode[r.node_id] = Number(r.triggered) || 0;
  // Flow tab: the live page's Flow builder (FlowCanvasFrame / FlowConnector / FlowNodeHeader), read-only.
  // Clicking a send step opens its numbers (StepStatsCard, as live) and the archived message preview.
  const flowSlot = (
    <FlowCanvasFrame steps={nodes.length}>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 560px)', justifyContent: 'center', gap: 14, alignItems: 'start' }} aria-label="Journey steps (archive)">
        {nodes.map((n, i) => {
          const color = NODE_COLORS[n.type] || 'var(--text-tertiary)';
          const status = d.detail.node_statuses?.[n.id];
          const open = expanded === n.id;
          const tpl = n.type === 'action' ? getNodeTemplate(n) : null;
          const canOpen = n.type === 'action';
          return (
            <div key={n.id} style={{ width: '100%', position: 'relative' }}>
              {i > 0 && <FlowConnector fromColor={NODE_COLORS[nodes[i - 1]?.type] || color} color={color} />}
              <div
                style={{
                  background: 'var(--bg-card)',
                  borderTop: `1px solid ${open ? color + '60' : 'var(--border-color)'}`,
                  borderRight: `1px solid ${open ? color + '60' : 'var(--border-color)'}`,
                  borderBottom: `1px solid ${open ? color + '60' : 'var(--border-color)'}`,
                  borderLeft: `4px solid ${color}`,
                  borderRadius: 12, padding: '14px 16px',
                  boxShadow: open ? `0 4px 16px ${color}15` : 'var(--shadow)', transition: 'all 0.3s ease',
                }}
              >
                {/* The header row opens / closes the step's numbers (send steps only). */}
                <div
                  role={canOpen ? 'button' : undefined}
                  aria-expanded={canOpen ? open : undefined}
                  tabIndex={canOpen ? 0 : undefined}
                  onClick={() => canOpen && setExpanded(open ? null : n.id)}
                  onKeyDown={e => { if (canOpen && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setExpanded(open ? null : n.id); } }}
                  style={{ cursor: canOpen ? 'pointer' : 'default' }}
                >
                <FlowNodeHeader
                  node={n}
                  color={color}
                  lifecycle={(status || 'completed').toUpperCase()}
                  pending={status === 'pending'}
                  continuous={d.detail.journey_type === 'gtm'}
                  template={tpl}
                  rankingSource={d.detail.node_ranking_sources?.[n.id]}
                  people={d.detail.node_stats?.[n.id] as StepPeople | undefined}
                  unsub={d.detail.nodeUnsubCounts?.[n.id] || 0}
                  preExistingUnsub={Number(d.detail.entryStats?.pre_existing_unsub) || 0}
                  sent={eventsByNode[n.id]?.action_sent || 0}
                >
                  {canOpen && <ChevronDown size={14} color="var(--text-muted)" style={{ transform: open ? 'rotate(180deg)' : 'none', transition: '0.2s' }} />}
                </FlowNodeHeader>
                </div>
                {open && (
                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--border-color)' }}>
                    <StepStatsCard
                      m={stepMetrics(n, d.campaign, undefined, eventsByNode[n.id], Number(d.detail.node_stats?.[n.id]?.active) || 0)}
                      reached={reachedByNode[n.id]}
                      booked={d.nodeConversions?.[n.id]?.converted ?? 0}
                    />
                    {tpl && (
                      <div style={{ marginTop: 10, display: 'flex', justifyContent: 'flex-end' }}>
                        <Button size="sm" onClick={() => setPreview(n)}><Eye size={14} /> Preview</Button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </FlowCanvasFrame>
  );

  return (
    <>
      <JourneyDetailOverview
        journeyId={Number(id)}
        detail={d.detail}
        channels={channels}
        firstSendAt={firstSendAt}
        failedTotal={Number(d.campaign.totals?.total_failed) || 0}
        sentByNode={chart?.sent || {}}
        openedByNode={chart?.opened || {}}
        clickedByNode={chart?.clicked || {}}
        deliveryLoaded
        notSent={activity.notSent}
        queueStats={null}
        timeline={activity.timeline}
        entries={people.rows}
        entriesTotal={people.total}
        entriesLoading={people.loading}
        entriesError={people.error}
        entriesPage={people.page}
        entriesStatus={people.status}
        entriesQuery={people.q}
        starting={false}
        suggestLoading={false}
        previewLoading={false}
        section={section}
        onSectionChange={changeSection}
        flowSlot={flowSlot}
        advancedSlot={section === 'advanced' ? <ComparePanel id={id} nodes={nodes} archive={archiveSide} /> : undefined}
        getNodeTemplate={getNodeTemplate}
        readOnly
        notice={notice}
        readOnlyActions={(
          <Link href={`/journeys/${id}`} style={{ textDecoration: 'none' }}>
            <Button size="sm"><ExternalLink size={14} /> Open live page</Button>
          </Link>
        )}
        onBack={() => router.push('/journeys/archive')}
        onEdit={() => {}}
        onStart={() => {}}
        onPauseResume={() => {}}
        onAISuggest={() => {}}
        onCopyId={() => { void navigator.clipboard?.writeText(String(id)).catch(() => {}); }}
        onDelete={() => {}}
        onEditSteps={() => changeSection('flow')}
        onOpenTab={tab => changeSection(tab === 'entries' ? 'people' : 'advanced')}
        onEntriesQuery={(page, status, q) => { void loadPeople(page, status, q ?? people.q); }}
        onPreviewNode={node => setPreview(node)}
        onRetryBlocked={() => {}}
        onLoadEntries={() => { void loadPeople(); }}
        onLoadDelivery={() => {}}
      />
      {preview && String(preview.data?.channel || 'email').toLowerCase() === 'email' && (
        <ArchivedEmailModal journeyId={id} nodeId={preview.id} label={preview.data?.label as string | undefined} onClose={() => setPreview(null)} />
      )}
      {preview && String(preview.data?.channel || 'email').toLowerCase() !== 'email' && (
        <ArchivedMessageModal journeyId={id} nodeId={preview.id} label={preview.data?.label as string | undefined} onClose={() => setPreview(null)} />
      )}
      <style jsx global>{`.spin { animation: spin 1s linear infinite; } @keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </>
  );
}
