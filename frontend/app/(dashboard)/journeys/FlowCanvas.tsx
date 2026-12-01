'use client';

/**
 * FlowCanvas — the Flow tab's "Flow builder" pieces, shared by the live journey page
 * (/journeys/<id>, which adds editing, live refresh and the expanded step tools around them) and
 * the archive copy (/journeys/archive/<id>, read-only), so a step looks the same on both:
 *   FlowCanvasFrame — the card with the "Flow builder · N steps" header and the colour legend
 *   FlowConnector   — the dot / line / arrow between two steps (read-only form)
 *   FlowNodeHeader  — the inside of a step card: icon, type, status chip, channel, name, template,
 *                     AI-ranking badge, people pills, "already unsub", SENT count
 */

import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Bell, Clock, GitBranch, Globe, Layers, Mail, MessageCircle, MessageSquare, Send, Smartphone, Target, Zap } from 'lucide-react';
import type { ContentTemplate, JourneyNode } from '@/types/f1Journeys';

export const NODE_COLORS: Record<string, string> = {
  trigger: 'var(--red)', action: 'var(--green)', condition: 'var(--yellow)',
  wait: 'var(--yellow)', goal: 'var(--purple)',
};
export const NODE_ICONS: Record<string, LucideIcon> = {
  trigger: Zap, action: Send, condition: GitBranch, wait: Clock, goal: Target,
};
export const NODE_LABELS: Record<string, string> = {
  trigger: 'Entry Trigger', action: 'Send Message', condition: 'Branch',
  wait: 'Wait / Delay', goal: 'Conversion Goal',
};
export const CHANNEL_CONFIG: Record<string, { color: string; icon: LucideIcon; label: string }> = {
  whatsapp: { color: '#25d366', icon: MessageCircle, label: 'WhatsApp' },
  email: { color: 'var(--red)', icon: Mail, label: 'Email' },
  sms: { color: 'var(--orange)', icon: Smartphone, label: 'SMS' },
  push: { color: 'var(--purple)', icon: Bell, label: 'Push' },
  rcs: { color: 'var(--yellow)', icon: MessageSquare, label: 'RCS' },
  web: { color: 'var(--brand-primary)', icon: Globe, label: 'Web' },
};

const fmt = (n: unknown) => Number(n || 0).toLocaleString();

/** The Flow builder card: header (title, step count, legend, optional actions) + the canvas body. */
export function FlowCanvasFrame({ steps, actions, children }: { steps: number; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
      <div className="flex justify-between items-center" style={{ padding: '16px 20px', borderBottom: '1px solid var(--border-color)' }}>
        <div className="flex items-center gap-2">
          <Layers size={16} color="var(--text-secondary)" />
          <span className="font-semibold text-secondary" style={{ fontSize: 14, textTransform: 'uppercase', letterSpacing: '0.5px' }}>
            Flow builder
          </span>
          <span className="badge badge-gray">{steps} {steps === 1 ? 'step' : 'steps'}</span>
        </div>
        <div className="flex items-center gap-4">
          <div className="flex gap-3" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {Object.entries(NODE_COLORS).map(([type, color]) => (
              <span key={type} className="flex items-center gap-1">
                <span style={{ width: 8, height: 8, borderRadius: 2, background: color }} />
                {type}
              </span>
            ))}
          </div>
          {actions}
        </div>
      </div>
      <div style={{ padding: '24px 32px', background: 'linear-gradient(180deg, var(--bg-secondary) 0%, var(--bg-card) 100%)', minHeight: 200 }}>
        {children}
      </div>
    </div>
  );
}

/** The read-only edge between two steps: a dot leaving the previous step, a line, an arrowhead. */
export function FlowConnector({ fromColor, color }: { fromColor: string; color: string }) {
  return (
    <div className="flex flex-col items-center" style={{ position: 'relative', marginTop: -14 }}>
      <div style={{ width: 8, height: 8, borderRadius: '50%', background: fromColor, opacity: 0.9 }} />
      <div style={{ width: 2, height: 14, background: color, opacity: 0.6 }} />
      <div style={{ width: 2, height: 22, background: color, opacity: 0.6 }} />
      <div style={{ width: 0, height: 0, borderLeft: '6px solid transparent', borderRight: '6px solid transparent', borderTop: `8px solid ${color}`, opacity: 0.8, marginBottom: 2 }} />
    </div>
  );
}

/** Per-step people counts (detail.node_stats[nodeId]). */
export interface StepPeople { active?: number; exited_booked?: number; completed?: number; exited?: number }

interface FlowNodeHeaderProps {
  node: JourneyNode;
  /** Step colour (grey while the journey is a draft). */
  color: string;
  /** Status chip: PENDING | RUNNING | SENDING | WAITING | MONITORING | PAUSED | COMPLETED; null = none. */
  lifecycle: string | null;
  /** The step hasn't run (backend status 'pending'): no counts. */
  pending?: boolean;
  /** Continuous (gtm) journey: RUNNING shows as a green LIVE. */
  continuous?: boolean;
  template?: ContentTemplate | null;
  /** 'claude' | 'fallback' — the AI-ranking badge on send steps. */
  rankingSource?: string;
  /** People pills under the name; omitted for pending / wait / trigger steps. */
  people?: StepPeople | null;
  unsub?: number;
  /** Entry trigger only: people already unsubscribed when the journey started. */
  preExistingUnsub?: number;
  /** Messages sent (action_sent) — shown big on the right when > 0. */
  sent?: number;
  /** Extra controls at the end of the row (refresh, edit, expand chevron…). */
  children?: ReactNode;
}

export function FlowNodeHeader({ node, color, lifecycle, pending = false, continuous, template, rankingSource, people, unsub = 0, preExistingUnsub = 0, sent = 0, children }: FlowNodeHeaderProps) {
  const Icon = NODE_ICONS[node.type] || Target;
  const nodeTrack = node.data?.track || 'all';
  const isWhatsApp = (node.data?.channel || '').toLowerCase() === 'whatsapp';
  const restChannel = (node.data?.restChannel || 'email').toLowerCase();
  const trackNote = nodeTrack === 'indian' ? '🇮🇳 Indian only' : nodeTrack === 'rest' ? '🌍 Rest of World only' : null;
  const restPairNote = isWhatsApp && nodeTrack === 'all' ? `🌍 Rest of World gets ${restChannel}` : null;
  const chConf = node.data?.channel ? CHANNEL_CONFIG[node.data.channel.toLowerCase()] : null;
  const ChIcon = chConf?.icon;
  const lc = lifecycle ? ({
    PENDING: { bg: 'rgba(156,163,175,0.15)', color: '#9ca3af', dot: false, label: 'PENDING' },
    // Continuous journeys never "complete": RUNNING means always listening, so it reads as LIVE.
    RUNNING: continuous ? { bg: 'rgba(34,197,94,0.14)', color: '#22c55e', dot: true, label: 'LIVE' } : { bg: color + '20', color, dot: true, label: 'RUNNING' },
    SENDING: { bg: 'rgba(59,130,246,0.15)', color: '#3b82f6', dot: true, label: 'SENDING' },
    WAITING: { bg: 'rgba(251,146,60,0.15)', color: '#fb923c', dot: false, label: 'WAITING' },
    MONITORING: { bg: 'rgba(139,92,246,0.15)', color: '#8b5cf6', dot: true, label: 'MONITORING' },
    PAUSED: { bg: 'rgba(251,146,60,0.15)', color: '#fb923c', dot: false, label: 'PAUSED' },
    COMPLETED: { bg: 'rgba(34,197,94,0.12)', color: '#22c55e', dot: false, label: '✓ DONE' },
  }[lifecycle] || { bg: 'rgba(156,163,175,0.15)', color: '#9ca3af', dot: false, label: lifecycle }) : null;
  const showCounts = !pending && node.type !== 'wait' && node.type !== 'trigger';
  const pill = (bg: string, fg: string, text: string, title?: string) => (
    <span title={title} style={{ display: 'inline-flex', alignItems: 'center', gap: 2, padding: '2px 6px', borderRadius: 8, background: bg, color: fg, fontWeight: 700 }}>{text}</span>
  );

  return (
    <div className="flex items-center gap-3" data-testid="flow-node">
      <div className="flex items-center justify-center shrink-0" style={{ width: 40, height: 40, borderRadius: 10, background: color + '12', color }}>
        <Icon size={20} />
      </div>

      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="flex items-center gap-2 flex-wrap">
          <span style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.5px', color, lineHeight: 1 }}>
            {NODE_LABELS[node.type] || node.type}
          </span>
          {lc && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', borderRadius: 20, fontSize: 9, fontWeight: 800, background: lc.bg, color: lc.color, letterSpacing: '0.8px', textTransform: 'uppercase' }}>
              {lc.dot && <span style={{ width: 5, height: 5, borderRadius: '50%', background: lc.color, display: 'inline-block', animation: 'simDot 1s ease-in-out infinite' }} />}
              {lc.label}
            </span>
          )}
          {chConf && ChIcon && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, padding: '2px 8px', borderRadius: 12, fontSize: 10, fontWeight: 600, background: chConf.color + '12', color: chConf.color }}>
              <ChIcon size={10} /> {chConf.label}
            </span>
          )}
          {trackNote && (
            <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: 10, fontWeight: 600, background: nodeTrack === 'indian' ? '#FF993318' : '#3B82F618', color: nodeTrack === 'indian' ? '#FF9933' : '#3B82F6' }}>{trackNote}</span>
          )}
          {restPairNote && (
            <span style={{ padding: '2px 8px', borderRadius: 12, fontSize: 10, fontWeight: 600, background: '#3B82F618', color: '#3B82F6' }}>{restPairNote}</span>
          )}
          {node.data?.timing && (
            <span className="flex items-center gap-0.5" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
              <Clock size={10} /> {node.data.timing}
            </span>
          )}
        </div>
        {node.data?.label && (
          <div className="font-medium" style={{ fontSize: 13, color: 'var(--text-primary)', marginTop: 4 }}>{node.data.label}</div>
        )}
        {node.type === 'action' && template && (
          <div style={{ fontSize: 10, color: 'var(--text-tertiary)', marginTop: 2, display: 'flex', alignItems: 'center', gap: 4 }}>
            <Mail size={9} /> {template.name}{template.subject ? ` — ${template.subject}` : ''}
          </div>
        )}
        {node.type === 'action' && rankingSource && (
          <div style={{
            marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 8,
            background: rankingSource === 'claude' ? 'rgba(139,92,246,0.1)' : 'rgba(251,146,60,0.12)',
            color: rankingSource === 'claude' ? '#8b5cf6' : '#f97316',
            border: `1px solid ${rankingSource === 'claude' ? 'rgba(139,92,246,0.25)' : 'rgba(251,146,60,0.3)'}`,
          }}>
            {rankingSource === 'claude' ? '✨ AI-ranked' : '⚠ Fallback ranking (Claude unavailable)'}
          </div>
        )}
        {showCounts && people && (
          <div className="flex gap-2 flex-wrap" style={{ fontSize: 10, marginTop: 6 }}>
            {(people.active || 0) > 0 && pill('rgba(59,130,246,0.1)', '#3b82f6', `${fmt(people.active)} active`)}
            {(people.exited_booked || 0) > 0 && pill('rgba(34,197,94,0.1)', '#22c55e', `${fmt(people.exited_booked)} booked`)}
            {unsub > 0 && pill('rgba(239,68,68,0.1)', '#ef4444', `${fmt(unsub)} unsub`)}
            {(people.completed || 0) > 0 && pill('rgba(156,163,175,0.1)', '#9ca3af', `${fmt(people.completed)} done`)}
            {(people.exited || 0) > 0 && pill('rgba(245,158,11,0.12)', '#f59e0b', `${fmt(people.exited)} exited`, 'Exited here (purchased / unsubscribed)')}
          </div>
        )}
      </div>

      {node.type === 'trigger' && preExistingUnsub > 0 && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0, padding: '3px 8px', borderRadius: 8, fontSize: 10, background: 'rgba(239,68,68,0.08)', color: '#ef4444', fontWeight: 700, border: '1px solid rgba(239,68,68,0.2)' }}>
          {fmt(preExistingUnsub)} already unsub
        </span>
      )}

      {showCounts && sent > 0 && (
        <div className="text-right shrink-0">
          <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)' }}>{fmt(sent)}</div>
          <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase' }}>sent</div>
        </div>
      )}

      {children}
    </div>
  );
}
