'use client';

/**
 * ArchivedMessageModal — what an archived WhatsApp, SMS or RCS step sent, read from the archive in
 * S3 (GET /journey-archive/:id/nodes/:nodeId/message): the template, how many messages went and
 * when, and the message itself — the WhatsApp template as ChatHead rendered it when the journey was
 * archived, the SMS text as sent, or the RCS template the step used. The email counterpart is
 * ArchivedEmailModal.
 */

import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { X, Loader2, Info, MessageCircle } from 'lucide-react';
import { getArchivedNodeMessage } from '@/lib/api';
import { sanitizePreviewHtml, hasVisibleContent } from '../../content/WhatsAppTestSend';

/** GET /api/v3/journey-archive/:id/nodes/:nodeId/message → data */
interface ArchivedNodeMessage {
  node_id: string;
  channel: string;
  label?: string;
  template?: { id?: string | number | null; name?: string | null; code?: string | null; type?: string | null };
  template_name?: string | null;
  messages?: number | null;
  failed?: number | null;
  first_sent_at?: string | null;
  last_sent_at?: string | null;
  sender_mask?: string | null;
  preview?: string | null;        // SMS text (or a WhatsApp preview the send log kept)
  preview_html?: string | null;   // WhatsApp template as ChatHead rendered it at archive time
  preview_error?: string | null;
  archived_at?: string | null;
}

const CHANNEL_LABEL: Record<string, string> = { whatsapp: 'WhatsApp', sms: 'SMS', rcs: 'RCS', push: 'Push' };
const fmt = (n: unknown) => (n == null ? '—' : (Number(n) || 0).toLocaleString('en-US'));
const fmtDate = (ts: string | null | undefined) => (ts ? new Date(ts).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

interface ArchivedMessageModalProps { journeyId: number | string; nodeId: string; label?: string; onClose: () => void }

export default function ArchivedMessageModal({ journeyId, nodeId, label: stepLabel, onClose }: ArchivedMessageModalProps) {
  const [state, setState] = useState<{ loading: boolean; data?: ArchivedNodeMessage; error?: string }>({ loading: true });

  useEffect(() => {
    (getArchivedNodeMessage(journeyId, nodeId) as Promise<{ data: ArchivedNodeMessage }>)
      .then(res => setState({ loading: false, data: res.data }))
      .catch((e: Error) => setState({ loading: false, error: e.message }));
  }, [journeyId, nodeId]);

  const d = state.data;
  const channel = CHANNEL_LABEL[d?.channel || ''] || d?.channel || 'Message';
  const html = d?.preview_html ? sanitizePreviewHtml(d.preview_html) : '';
  const showHtml = !!html && hasVisibleContent(html);
  const templateName = d?.template_name || d?.template?.name || d?.template?.code || (d?.template?.id != null ? `#${d.template.id}` : '—');
  const label: CSSProperties = { fontSize: 11, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.3, fontWeight: 700 };

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
      <div onClick={e => e.stopPropagation()} className="card" role="dialog" aria-label={`${channel} message for ${stepLabel || nodeId}`}
        style={{ width: 'min(720px, 100%)', maxHeight: '92vh', display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden', background: 'var(--card)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 18px', borderBottom: '1px solid var(--border)' }}>
          <MessageCircle size={16} color="#16a34a" />
          <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
            {stepLabel || nodeId} <span style={{ color: 'var(--text-tertiary)', fontWeight: 400 }}>· {channel}</span>
          </div>
          <button onClick={onClose} aria-label="Close" style={{ marginLeft: 'auto', border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-tertiary)' }}><X size={18} /></button>
        </div>

        {state.loading && <div style={{ padding: 24, color: 'var(--text-tertiary)' }}><Loader2 size={14} className="spin" style={{ verticalAlign: -2, marginRight: 6 }} /> Loading message from archive…</div>}
        {state.error && <div role="alert" style={{ padding: 24, color: '#ef4444' }}>{state.error}</div>}

        {d && (
          <div style={{ overflowY: 'auto', padding: 18, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
              <div><div style={label}>Template</div><div style={{ color: 'var(--text-primary)' }}>{templateName}</div></div>
              <div><div style={label}>Messages</div><div style={{ color: 'var(--text-primary)' }}>{fmt(d.messages)}{d.failed ? ` (${fmt(d.failed)} failed)` : ''}</div></div>
              <div><div style={label}>Sent on</div><div style={{ color: 'var(--text-primary)' }}>{d.first_sent_at ? `${fmtDate(d.first_sent_at)}${fmtDate(d.last_sent_at) !== fmtDate(d.first_sent_at) ? ` → ${fmtDate(d.last_sent_at)}` : ''}` : '—'}</div></div>
              {d.sender_mask && <div><div style={label}>Sender</div><div style={{ color: 'var(--text-primary)' }}>{d.sender_mask}</div></div>}
            </div>

            {showHtml ? (
              <>
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}><Info size={12} style={{ verticalAlign: -2, marginRight: 4 }} />The template as ChatHead showed it when the journey was archived; personal fields were filled per contact at send time.</div>
                <div data-testid="archived-wa-preview" style={{ alignSelf: 'flex-start', maxWidth: 420, padding: 12, borderRadius: 12, background: '#dcf8c6', color: '#111', fontSize: 14, lineHeight: 1.45, overflowWrap: 'anywhere' }}
                  dangerouslySetInnerHTML={{ __html: html }} />
              </>
            ) : d.preview ? (
              <pre data-testid="archived-text-preview" style={{ margin: 0, padding: 12, borderRadius: 8, background: 'var(--bg-secondary)', color: 'var(--text-primary)', whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 14 }}>{d.preview}</pre>
            ) : (
              <div style={{ color: 'var(--text-tertiary)' }}>
                No message content was archived for this step{d.preview_error ? ` (ChatHead: ${d.preview_error})` : ''}. The template and counts above are what the archive kept.
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
