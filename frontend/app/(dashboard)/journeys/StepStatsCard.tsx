'use client';

/**
 * StepStatsCard — the numbers under a send-message step on the Flow tab:
 * SENT | PENDING | OPENED | CLICKED, then DELIVERED | FAILED | BOUNCED, then "N contacts reached
 * this step". Used by the live page (/journeys/<id>) and by the archive copy
 * (/journeys/archive/<id>), so both compute and show a step's numbers the same way.
 */

import type { CampaignData, JourneyNode, NodeCampaign } from '@/types/f1Journeys';

const fmt = (n: unknown) => Number(n || 0).toLocaleString();
const int = (v: unknown) => parseInt(String(v ?? ''), 10) || 0;

export interface StepMetrics {
  sent: number; pending: number; opened: number; clicked: number;
  delivered: number; failed: number; bounced: number; blocked: number;
  /** Bot-filtered counts (email only); undefined when not reported. */
  humanOpened?: number; humanClicked?: number; landedClicked?: number;
}

/**
 * One step's numbers. WhatsApp steps read whatsapp_by_node (ChatHead counters); every other
 * channel reads the email-based maps, then the campaign row, then the step's journey events.
 * @param events  the step's journey events by type (detail.nodeAnalytics → { action_sent: n, … })
 * @param pending people waiting on this step now (detail.node_stats[id].active)
 */
export function stepMetrics(node: JourneyNode, c: CampaignData | null | undefined, camp: NodeCampaign | undefined,
  events: Record<string, number | string> | undefined, pending: number): StepMetrics {
  const isWa = String(node.data?.channel || '').toLowerCase() === 'whatsapp';
  const wa = isWa ? (c?.whatsapp_by_node?.[node.id] || {}) : null;
  const ev = events || {};
  if (wa) {
    return { sent: wa.sent || 0, pending, opened: wa.opened || 0, clicked: wa.clicked || 0, delivered: wa.delivered || 0,
      failed: wa.failed || 0, bounced: 0, blocked: int(ev.action_blocked) };
  }
  return {
    sent: c?.sent_by_node?.[node.id] ?? camp?.sent ?? int(ev.action_sent),
    pending,
    opened: c?.opens?.[node.id] ?? camp?.read ?? int(ev.action_read),
    clicked: c?.clicks?.[node.id] ?? c?.gtm_clicks?.[node.id] ?? camp?.clicked ?? int(ev.action_clicked),
    delivered: c?.delivered_by_node?.[node.id] ?? camp?.delivered ?? int(ev.action_delivered),
    failed: int(ev.action_failed) || camp?.failed || 0,
    bounced: c?.bounced_by_node?.[node.id] ?? camp?.bounced ?? int(ev.action_bounced),
    blocked: int(ev.action_blocked),
    humanOpened: c?.human_opens?.[node.id],
    humanClicked: c?.human_clicks?.[node.id],
    landedClicked: c?.landed_clicks?.[node.id],
  };
}

interface StepStatsCardProps {
  m: StepMetrics;
  /** Opened / clicked shimmer while the delivery report (their source) loads. */
  engagementLoading?: boolean;
  /** People who reached this step (detail.nodeEntryCounts). */
  reached?: number;
  /** People who booked after this step's message (live only — /node-conversions). */
  booked?: number;
}

export default function StepStatsCard({ m, engagementLoading = false, reached, booked }: StepStatsCardProps) {
  const openRate = m.sent > 0 && m.opened > 0 ? ((m.opened / m.sent) * 100).toFixed(1) : null;
  const clickRate = m.sent > 0 && m.clicked > 0 ? ((m.clicked / m.sent) * 100).toFixed(1) : null;
  const primary = [
    { label: 'SENT', value: m.sent, color: m.sent > 0 ? 'var(--green)' : 'var(--text-muted)', sub: null, shimmer: false, extra: [] as Array<{ label: string; value: number; color: string }> },
    { label: 'PENDING', value: m.pending, color: m.pending > 0 ? '#f59e0b' : 'var(--text-muted)', sub: null, shimmer: false, extra: [] },
    { label: 'OPENED', value: m.opened, color: m.opened > 0 ? '#3b82f6' : 'var(--text-muted)', sub: openRate, shimmer: engagementLoading,
      extra: m.humanOpened != null ? [{ label: 'Human', value: m.humanOpened, color: '#3b82f6' }] : [] },
    { label: 'CLICKED', value: m.clicked, color: m.clicked > 0 ? '#8b5cf6' : 'var(--text-muted)', sub: clickRate, shimmer: engagementLoading,
      extra: [
        ...(m.humanClicked != null ? [{ label: 'Human', value: m.humanClicked, color: '#8b5cf6' }] : []),
        ...(m.landedClicked != null ? [{ label: 'Landed', value: m.landedClicked, color: '#22c55e' }] : []),
      ] },
  ];
  return (
    <div data-testid="step-stats">
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 8, marginBottom: 8 }}>
        {primary.map(s => (
          <div key={s.label} style={{ background: 'var(--bg-secondary)', borderRadius: 10, padding: '12px 8px', textAlign: 'center', border: '1px solid var(--border-color)' }}>
            {s.shimmer ? (
              <>
                <div className="skeleton" style={{ width: 56, height: 22, borderRadius: 4, margin: '0 auto 6px' }} />
                <div style={{ fontSize: 9, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.5px' }}>{s.label}</div>
              </>
            ) : (
              <>
                <div style={{ fontSize: 20, fontWeight: 700, color: s.color }}>{fmt(s.value)}</div>
                <div style={{ fontSize: 9, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.5px', marginTop: 2 }}>{s.label}</div>
                {s.sub && <div style={{ fontSize: 10, color: s.color, marginTop: 2, fontWeight: 600 }}>{s.sub}% rate</div>}
                {s.extra.map(e => (
                  <div key={e.label} title="Bot-filtered: Human = clicked/opened after the scanner window; Landed = reached the website (GTM)"
                    style={{ fontSize: 9.5, color: e.color, marginTop: 2, fontWeight: 600 }}>
                    {e.label}: {fmt(e.value)}
                  </div>
                ))}
              </>
            )}
          </div>
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginBottom: 8 }}>
        {[
          { label: 'DELIVERED', value: m.delivered, color: m.delivered > 0 ? '#22c55e' : 'var(--text-muted)' },
          { label: 'FAILED', value: m.failed, color: m.failed > 0 ? 'var(--red)' : 'var(--text-muted)' },
          { label: 'BOUNCED', value: m.bounced, color: m.bounced > 0 ? 'var(--orange)' : 'var(--text-muted)' },
        ].map(s => (
          <div key={s.label} style={{ background: 'var(--bg-secondary)', borderRadius: 10, padding: '10px 8px', textAlign: 'center', border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 17, fontWeight: 700, color: s.color }}>{fmt(s.value)}</div>
            <div style={{ fontSize: 9, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.5px', marginTop: 2 }}>{s.label}</div>
          </div>
        ))}
      </div>
      {reached != null && reached > 0 && (
        <div style={{ marginBottom: 8, padding: '6px 10px', borderRadius: 8, background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', fontSize: 12 }}>
          <span style={{ color: 'var(--text-tertiary)' }}>
            <strong style={{ color: '#3b82f6' }}>{fmt(reached)}</strong> contacts reached this step
          </span>
          {!!booked && (
            <span style={{ color: 'var(--text-tertiary)' }}>
              {' · '}<strong style={{ color: 'var(--purple)' }}>{fmt(booked)}</strong> booked after this email
            </span>
          )}
        </div>
      )}
    </div>
  );
}
