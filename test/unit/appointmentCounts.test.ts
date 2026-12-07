import { describe, it, expect } from 'vitest';
import { appointmentCounts, type ApptRow } from '../../src/server/domain/unitrustAppointments.js';

const row = (outcome: ApptRow['outcome'], i: number): ApptRow => ({
  id: String(i), lead_id: String(i), lead_name: `Lead ${i}`, lead_type: null, day: '2026-12-01', time: null, title: null,
  outcome, source: 'app', on_the_spot: false,
});

describe('appointmentCounts', () => {
  it('works out the presentation and sale rates', () => {
    const outcomes: ApptRow['outcome'][] = ['sold', 'prezi', 'prezi', 'sat_no_sale', 'no_show', 'rescheduled', 'pending', 'sold'];
    const c = appointmentCounts(outcomes.map(row));
    expect(c).toMatchObject({ appointments: 8, sat: 5, prezis: 4, sold: 2, sat_no_sale: 1, prezi: 2, no_show: 1, rescheduled: 1, pending: 1 });
    expect(c.prezi_rate).toBe(4 / 5);
    expect(c.prezi_close_rate).toBe(2 / 4);
    expect(c.sale_rate).toBe(2 / 8);
  });

  it('leaves the rates empty with nothing to divide by', () => {
    const c = appointmentCounts([row('pending', 1)]);
    expect([c.prezi_rate, c.prezi_close_rate]).toEqual([null, null]);
    expect(c.sale_rate).toBe(0);
    expect(appointmentCounts([]).sale_rate).toBeNull();
  });
});
