import { describe, it, expect, vi } from 'vitest';
import { computeNodeConversions, NODE_CONVERSIONS_SQL } from '../src/services/JourneyNodeConversionsService.js';

describe('computeNodeConversions (live /node-conversions and the journey archive)', () => {
  it('runs the booking-window SQL for the journey and shapes each step', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [
      { node_id: 'node_1', node_start: '2026-07-30', node_end: '2026-07-31', total_openers: '200', converted: '7' },
      { node_id: 'node_3', node_start: '2026-07-31', node_end: null, total_openers: '0', converted: '0' },
    ] });
    const out = await computeNodeConversions({ query }, 356);
    expect(query).toHaveBeenCalledWith(NODE_CONVERSIONS_SQL, [356]);
    expect(out.node_1).toEqual({ node_start: '2026-07-30', node_end: '2026-07-31', total_openers: 200, converted: 7, conversion_rate: 3.5 });
    expect(out.node_3.conversion_rate).toBe(0);                 // no openers → 0, not NaN
  });

  it('counts bookings from all 6 booking tables, per opener, inside the step window', () => {
    for (const t of ['rayna_tours', 'rayna_visas', 'rayna_packages', 'rayna_flights', 'rayna_hotels', 'rayna_others']) expect(NODE_CONVERSIONS_SQL).toContain(t);
    expect(NODE_CONVERSIONS_SQL).toContain('opened_at IS NOT NULL');
    expect(NODE_CONVERSIONS_SQL).toContain('COALESCE(nw.node_end, CURRENT_DATE + 1)');
  });
});
