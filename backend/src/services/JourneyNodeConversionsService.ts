/**
 * "Booked after this email" per step — people who opened a step's email and then made a booking
 * (any of the 6 rayna_* booking tables) between that step's first send and the next step's first
 * send (the last step: until today). Shown under each send step on the journey's Flow tab.
 *
 * Used by GET /journeys/:id/node-conversions (live) and by the journey archive, which stores the
 * result as node_conversions.json.gz because the booking tables are not archived.
 */

import type { NodeConversionRow } from '../types/u5Journeys.js';

export interface NodeConversion {
  node_start: Date | string | null;
  node_end: Date | string | null;
  total_openers: number;
  converted: number;
  conversion_rate: number;
}

/** Anything with node-pg's query() — the pool, or a read-only client. */
export interface Querier { query<R = unknown>(sql: string, params?: unknown[]): Promise<{ rows: R[] }> }

export const NODE_CONVERSIONS_SQL = `
      WITH node_windows AS (
        SELECT
          node_id,
          MIN(created_at)::date AS node_start,
          LEAD(MIN(created_at)::date) OVER (ORDER BY MIN(created_at)) AS node_end
        FROM email_send_log
        WHERE journey_id = $1
        GROUP BY node_id
      ),
      openers AS (
        SELECT DISTINCT node_id, unified_id
        FROM email_send_log
        WHERE journey_id = $1 AND opened_at IS NOT NULL
      ),
      all_bookings AS (
        SELECT unified_id, TO_DATE(booking_date, 'DD/MM/YYYY') AS bdate FROM rayna_tours    WHERE booking_date ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
        UNION ALL SELECT unified_id, TO_DATE(booking_date, 'DD/MM/YYYY') FROM rayna_visas    WHERE booking_date ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
        UNION ALL SELECT unified_id, TO_DATE(booking_date, 'DD/MM/YYYY') FROM rayna_packages WHERE booking_date ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
        UNION ALL SELECT unified_id, TO_DATE(booking_date, 'DD/MM/YYYY') FROM rayna_flights  WHERE booking_date ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
        UNION ALL SELECT unified_id, TO_DATE(booking_date, 'DD/MM/YYYY') FROM rayna_hotels   WHERE booking_date ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
        UNION ALL SELECT unified_id, TO_DATE(booking_date, 'DD/MM/YYYY') FROM rayna_others   WHERE booking_date ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
      ),
      converted_per_node AS (
        SELECT DISTINCT nw.node_id, o.unified_id
        FROM node_windows nw
        JOIN openers o ON o.node_id = nw.node_id
        JOIN all_bookings b ON b.unified_id = o.unified_id
          AND b.bdate >= nw.node_start
          AND b.bdate < COALESCE(nw.node_end, CURRENT_DATE + 1)
      )
      SELECT
        nw.node_id,
        nw.node_start,
        nw.node_end,
        COUNT(DISTINCT o.unified_id)   AS total_openers,
        COUNT(DISTINCT cpn.unified_id) AS converted
      FROM node_windows nw
      LEFT JOIN openers o   ON o.node_id = nw.node_id
      LEFT JOIN converted_per_node cpn ON cpn.node_id = nw.node_id AND cpn.unified_id = o.unified_id
      GROUP BY nw.node_id, nw.node_start, nw.node_end
      ORDER BY nw.node_start
    `;

export async function computeNodeConversions(q: Querier, journeyId: number): Promise<Record<string, NodeConversion>> {
  const { rows } = await q.query<NodeConversionRow>(NODE_CONVERSIONS_SQL, [journeyId]);
  const out: Record<string, NodeConversion> = {};
  for (const row of rows) {
    const openers = parseInt(row.total_openers) || 0;
    const converted = parseInt(row.converted) || 0;
    out[row.node_id] = {
      node_start: row.node_start,
      node_end: row.node_end,
      total_openers: openers,
      converted,
      conversion_rate: openers > 0 ? Math.round((converted / openers) * 10000) / 100 : 0,
    };
  }
  return out;
}
