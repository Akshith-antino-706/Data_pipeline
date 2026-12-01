// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import * as api from '@/lib/api';
import ArchivedJourneyPage from '@/app/(dashboard)/journeys/archive/[id]/page';

vi.mock('@/lib/api');
const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: () => {}, back: () => {}, prefetch: () => {}, refresh: () => {} }),
  useParams: () => ({ id: '527' }),
  usePathname: () => '/journeys/archive/527',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));

const NODES = [
  { id: 'node_0', type: 'trigger', data: { label: 'Entry' } },
  { id: 'node_1', type: 'action', data: { label: 'AD Activities', channel: 'email', emailTemplateId: 9 } },
];
const DETAIL = {
  journey_id: 527, name: '23rd October - AD Activities', status: 'completed', journey_type: 'normal', conversion_rate: '0',
  nodes: NODES, edges: [], scheduled_start_at: '2026-10-23T12:00:00.000Z', total_entries: 747117,
  entryStats: { total_entries: '747117', active: '0', completed: '747113', exited_booked: '0', exited_unsubscribed: '4', pre_existing_unsub: 4, unsubscribed_from_journey: '2' },
  nodeAnalytics: [{ node_id: 'node_1', event_type: 'action_sent', event_count: 746800 }],
  nodeUnsubCounts: { node_1: 2 }, node_statuses: { node_0: 'completed', node_1: 'completed' },
  node_stats: { node_1: { active: 0, exited_booked: 0, completed: 747113, exited: 4 } },
};
const CAMPAIGN = {
  campaigns: [{ journey_node_id: 'node_1', sent_count: '746800', fail_count: '17', target_count: '748131', delivered_count: '0', read_count: '40000', gtm_click_count: '900', click_count: '900', bounce_count: '0', started_at: '2026-10-23T12:01:00Z' }],
  totals: { total_failed: 17 }, opens: { node_1: 40000 }, gtm_clicks: { node_1: 900 }, delivered_by_node: { node_1: 0 }, bounced_by_node: { node_1: 0 },
  human_opens: { node_1: 39000 }, human_clicks: { node_1: 850 },
};
const NOT_SENT = { total: 2, byReason: { frequency_capped: 2 }, byNode: { node_1: { total: 2, byReason: { frequency_capped: 2 } } } };
const TIMELINE = [{ nodeId: 'node_1', status: 'completed', triggeredAt: '2026-10-23 17:31 IST', completedAt: '2026-10-23 21:30 IST', entryCount: 746800 }];

beforeEach(() => {
  for (const fn of Object.values(api)) if (vi.isMockFunction(fn)) fn.mockResolvedValue({});
  vi.mocked(api.getArchivedJourneyDetail).mockResolvedValue({ data: {
    detail: DETAIL, campaign: CAMPAIGN, templates: { 9: { id: 9, name: 'AD Activities template' } }, archived_at: '2026-11-29T18:18:16Z',
    missing: ['journey_node_rankings', 'journey_skip_log', 'campaigns', 'contact phone / booking status'],
  } });
  vi.mocked(api.getArchivedJourneyActivity).mockResolvedValue({ data: { timeline: { timeline: TIMELINE }, notSent: NOT_SENT } });
  vi.mocked(api.getArchivedJourneyEntries).mockResolvedValue({ data: [
    { entry_id: '1', current_node_id: 'node_1', name: 'Ana', email: 'ana@example.com', status: 'completed', entered_at: '2026-10-23T10:00:00Z' },
  ], total: 747117 });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); push.mockReset(); });

describe('Journey archive copy (/journeys/archive/527)', () => {
  it('renders the journey detail screen from the archive, read-only, with an archive notice', async () => {
    render(<ArchivedJourneyPage />);
    expect(await screen.findByRole('heading', { level: 1, name: '23rd October - AD Activities' })).toBeTruthy();
    expect(screen.getByRole('note').textContent).toContain('Archive copy');
    expect(screen.getByRole('note').textContent).toContain('journey_skip_log');
    expect(api.getArchivedJourneyDetail).toHaveBeenCalledWith('527');
    expect(api.getArchivedJourneyActivity).toHaveBeenCalledWith('527');
    // read-only: none of the live journey's actions
    for (const name of [/^Edit$/, /More/, /Pause/, /Start journey/, /Open flow builder/]) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('link', { name: /Open live page/ }).getAttribute('href')).toBe('/journeys/527');
    // never calls the live endpoints until asked to compare
    expect(api.getJourney).not.toHaveBeenCalled();
    expect(api.getJourneyEntries).not.toHaveBeenCalled();
  });

  it('loads the people list from the archive when the People tab opens', async () => {
    render(<ArchivedJourneyPage />);
    await screen.findByRole('heading', { level: 1 });
    fireEvent.click(screen.getByRole('tab', { name: /People/ }));
    await waitFor(() => expect(api.getArchivedJourneyEntries).toHaveBeenCalledWith('527', { page: 1, limit: 50 }));
    expect(await screen.findByText('ana@example.com', { exact: false })).toBeTruthy();
  });

  it('Advanced → Compare with live data lists every number side by side and reports matches', async () => {
    vi.mocked(api.getJourney).mockResolvedValue({ data: DETAIL });
    vi.mocked(api.getJourneyCampaignAnalytics).mockResolvedValue({ data: CAMPAIGN });
    vi.mocked(api.getJourneyNotSent).mockResolvedValue({ data: NOT_SENT });
    vi.mocked(api.getJourneyTimeline).mockResolvedValue({ data: { timeline: TIMELINE } });
    vi.mocked(api.getJourneyEntries).mockResolvedValue({ data: [], total: 747117 });
    render(<ArchivedJourneyPage />);
    await screen.findByRole('heading', { level: 1 });
    fireEvent.click(screen.getByRole('tab', { name: /Advanced/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Compare with live data/ }));
    const summary = await screen.findByTestId('compare-summary');
    expect(summary.textContent).toMatch(/^All \d+ values match$/);
    expect(api.getJourney).toHaveBeenCalledWith('527');
  });

  it('flags a number that differs between live and archive', async () => {
    vi.mocked(api.getJourney).mockResolvedValue({ data: { ...DETAIL, entryStats: { ...DETAIL.entryStats, unsubscribed_from_journey: '3' } } });
    vi.mocked(api.getJourneyCampaignAnalytics).mockResolvedValue({ data: CAMPAIGN });
    vi.mocked(api.getJourneyNotSent).mockResolvedValue({ data: NOT_SENT });
    vi.mocked(api.getJourneyTimeline).mockResolvedValue({ data: { timeline: TIMELINE } });
    vi.mocked(api.getJourneyEntries).mockResolvedValue({ data: [], total: 747117 });
    render(<ArchivedJourneyPage />);
    await screen.findByRole('heading', { level: 1 });
    fireEvent.click(screen.getByRole('tab', { name: /Advanced/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Compare with live data/ }));
    expect((await screen.findByTestId('compare-summary')).textContent).toMatch(/^1 of \d+ values differ$/);
  });

  it('shows an error with a way back when the journey is not in the archive', async () => {
    vi.mocked(api.getArchivedJourneyDetail).mockRejectedValue(new Error('Journey not found in archive'));
    render(<ArchivedJourneyPage />);
    expect(await screen.findByText(/Couldn't load this journey from the archive/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to the archive' }));
    expect(push).toHaveBeenCalledWith('/journeys/archive');
  });
});

describe('Journey archive copy: WhatsApp steps', () => {
  const WA_NODES = [
    { id: 'node_0', type: 'trigger', data: { label: 'Entry' } },
    { id: 'node_1', type: 'action', data: { label: 'Visa offer', channel: 'whatsapp', waTemplateId: 41, waTemplateName: 'visa_offer_v2' } },
  ];
  const WA_CAMPAIGN = { campaigns: [], totals: { total_failed: 0 }, opens: {}, gtm_clicks: {}, delivered_by_node: {}, bounced_by_node: {},
    whatsapp_by_node: { node_1: { sent: 22254, failed: 0, delivered: 8762, opened: 4165, clicked: 0 } } };

  it('shows WhatsApp step numbers from the archive and previews the archived WhatsApp message', async () => {
    vi.mocked(api.getArchivedJourneyDetail).mockResolvedValue({ data: {
      detail: { ...DETAIL, name: 'visa affinity whatsapp send', nodes: WA_NODES, nodeAnalytics: [] }, campaign: WA_CAMPAIGN, templates: {},
      archived_at: '2026-12-01T18:15:00Z', missing: [],
    } });
    vi.mocked(api.getArchivedJourneyActivity).mockResolvedValue({ data: { timeline: { timeline: [] }, notSent: { total: 0, byReason: {}, byNode: {} } } });
    vi.mocked(api.getArchivedNodeMessage).mockResolvedValue({ data: {
      node_id: 'node_1', channel: 'whatsapp', template_name: 'visa_offer_v2', messages: 22254, failed: 0,
      first_sent_at: '2026-10-31T10:00:00Z', last_sent_at: '2026-10-31T10:30:00Z', preview_html: '<p>Your UAE visa from AED 299</p>',
    } });
    render(<ArchivedJourneyPage />);
    await screen.findByRole('heading', { level: 1, name: 'visa affinity whatsapp send' });
    expect(screen.getByRole('note').textContent).toContain('Every part of this journey is in the archive');
    // Opens on Flow (no ?tab), like the live page: the Flow builder with one card per step.
    expect(screen.getAllByTestId('flow-node')).toHaveLength(2);
    // Clicking the WhatsApp step opens the live card's numbers.
    fireEvent.click(screen.getByRole('button', { name: /Visa offer/ }));
    const card = screen.getByTestId('step-stats');
    for (const n of ['22,254', '4,165', '8,762']) expect(card.textContent).toContain(n);   // sent, opened, delivered
    expect(document.body.textContent).toContain('visa_offer_v2');        // its archived template name
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    await waitFor(() => expect(api.getArchivedNodeMessage).toHaveBeenCalledWith('527', 'node_1'));
    expect((await screen.findByTestId('archived-wa-preview')).textContent).toContain('Your UAE visa from AED 299');
    expect(api.getArchivedNodeEmail).not.toHaveBeenCalled();
  });
});

describe('Journey archive copy: tab in the URL', () => {
  afterEach(() => { window.history.replaceState(null, '', '/'); });

  it('opens on the tab named in ?tab= and keeps the URL in step with the tabs', async () => {
    window.history.replaceState(null, '', '/journeys/archive/527?tab=overview');
    render(<ArchivedJourneyPage />);
    await screen.findByRole('heading', { level: 1 });
    expect(screen.getByRole('tab', { name: /Overview/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('list', { name: 'Journey steps' })).toBeTruthy();   // Overview content

    fireEvent.click(screen.getByRole('tab', { name: /Advanced/ }));
    expect(window.location.search).toBe('?tab=advanced');
    fireEvent.click(screen.getByRole('tab', { name: /Flow/ }));
    expect(window.location.search).toBe('');
    expect(window.location.pathname).toBe('/journeys/archive/527');
  });

  it('opening on ?tab=people loads the people list straight away', async () => {
    window.history.replaceState(null, '', '/journeys/archive/527?tab=people');
    render(<ArchivedJourneyPage />);
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() => expect(api.getArchivedJourneyEntries).toHaveBeenCalledWith('527', { page: 1, limit: 50 }));
  });
});

describe('Journey archive copy: Flow step cards', () => {
  it('shows each send step with the live card numbers, including "booked after this email" from the archive', async () => {
    vi.mocked(api.getArchivedJourneyDetail).mockResolvedValue({ data: {
      detail: { ...DETAIL, nodeEntryCounts: [{ node_id: 'node_1', triggered: '747000', exited: '0' }] },
      campaign: CAMPAIGN, templates: { 9: { id: 9, name: 'AD Activities template' } },
      nodeConversions: { node_1: { converted: 312 } }, archived_at: '2026-11-29T18:18:16Z', missing: [],
    } });
    render(<ArchivedJourneyPage />);
    await screen.findByRole('heading', { level: 1 });
    // The collapsed card already shows what the live card shows: status, channel, template, people pills, SENT.
    const head = screen.getByRole('button', { name: /AD Activities/ });
    for (const t of ['Send Message', '✓ DONE', 'Email', 'AD Activities template', '2 unsub', '747,113 done', '746,800']) expect(head.textContent).toContain(t);
    expect(screen.getByText('4 already unsub')).toBeTruthy();            // on the entry trigger
    fireEvent.click(head);
    const card = screen.getByTestId('step-stats').textContent || '';
    for (const n of ['746,800', '40,000', '900', '747,000 contacts reached this step', '312 booked after this email']) expect(card).toContain(n);
  });
});

