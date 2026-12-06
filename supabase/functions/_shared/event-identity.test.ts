import { describe, expect, test } from 'bun:test';
import { backfillFields, canonicalVenue, dedupeEventList, isLikelyDuplicate, normalizeEventIdentity, sameVenue, verifiedTimeUpdates } from './event-identity';

const market = {
  title: 'Outer Sunset Farmers Market & Mercantile',
  location: '37th Avenue between Ortega and Quintara, 37th Ave & Ortega St',
  event_date: '2026-11-01', start_time: '2026-11-01T17:00:00Z',
  source_url: 'https://sunsetboard.org/listing/outer-sunset-farmers-market/',
};
const publisher = { ...market, title: "Sunset Farmer's Market", location: 'Sunset Chinese Cultural District (SCCD), 1400 Judah St', source_url: 'https://sfsccd.org/en/other-sunset-community-events/sunset-farmer-market-1793552400' };
const official = { ...market, location: "Outer Sunset Farmer's Market & Mercantile, 1994 37th Ave", source_url: 'https://sunsetmercantilesf.com/osfmm/' };
const celebration = { ...market, title: '5th Annual Día de los Muertos + Market in the Sunset', location: 'Sunset Mercantile', source_url: null, description: 'Music, dance, and community ofrendas.' };
const funcheap = { ...market, title: 'Día de los Muertos Outer Sunset', location: '37th Ave @ Ortega St', source_url: 'https://sf.funcheap.com/annual-da-de-los-muertos-sunset-sf/' };

describe('Outer Sunset farmers market cross-source identity', () => {
  test('matches named venues, apostrophes, and street-address variants', () => {
    expect(canonicalVenue(official.location)).toBe('Outer Sunset Farmers Market');
    expect(isLikelyDuplicate(market, official)).toBe(true);
  });
  test('uses verified listing provenance instead of publisher address', () => {
    expect(isLikelyDuplicate(market, publisher)).toBe(true);
    expect(normalizeEventIdentity(publisher).location).toBe('Outer Sunset Farmers Market, 37th Avenue between Ortega and Quintara');
  });
  test('combines all five listings and keeps celebration details', () => {
    const result = dedupeEventList<{ title: string; location: string; event_date: string; start_time: string; source_url: string | null; description?: string }>([market, publisher, official, celebration, funcheap]);
    expect(result.unique).toHaveLength(1);
    expect(result.dropped).toBe(4);
    expect(result.unique[0].title).toBe('Outer Sunset Farmers Market & Mercantile — Día de los Muertos');
    expect(result.unique[0].description).toBe(celebration.description);
  });
  test('preserves celebration details regardless of import order', () => {
    expect(backfillFields(market, celebration).title).toBe('Outer Sunset Farmers Market & Mercantile — Día de los Muertos');
    expect(dedupeEventList([celebration, official]).unique[0].title).toContain('Día de los Muertos');
  });
  test('keeps a separate library activity and market workshop', () => {
    expect(isLikelyDuplicate(market, { ...celebration, title: 'Activity: Día de los Muertos Spoon Calaveras', location: 'Ortega Library' })).toBe(false);
    expect(isLikelyDuplicate(market, { ...market, title: 'Día de los Muertos Art Workshop' })).toBe(false);
  });
  test('does not guess an unknown publisher or conflate Inner Sunset', () => {
    expect(isLikelyDuplicate(market, { ...publisher, source_url: 'https://example.com/market' })).toBe(false);
    expect(isLikelyDuplicate(market, { ...market, title: 'Inner Sunset Farmers Market', location: 'Inner Sunset Farmers Market' })).toBe(false);
  });
  test('keeps separate Sundays and distinct time windows', () => {
    expect(isLikelyDuplicate(market, { ...official, event_date: '2026-11-08' })).toBe(false);
    expect(isLikelyDuplicate(market, { ...official, start_time: '12:00' })).toBe(false);
    expect(isLikelyDuplicate(market, { ...official, start_time: '09:00' })).toBe(true);
  });
  test('reimporting the five variants adds nothing', () => {
    const first = dedupeEventList([market, publisher, official, celebration, funcheap]);
    expect(dedupeEventList([...first.unique, market, publisher, official, celebration, funcheap]).unique).toHaveLength(1);
  });
});

test('Surfrider title variants consolidate without absorbing another organization', () => {
  const a = { ...market, title: 'Ocean Beach Cleanup - Surfrider San Francisco', location: 'Ocean Beach' };
  const b = { ...market, title: 'Surfrider Foundation Beach Clean-up', location: 'Ocean Beach, 48th & Noriega' };
  expect(isLikelyDuplicate(a, b)).toBe(true);
  expect(isLikelyDuplicate(a, { ...b, title: 'Golden Gate National Parks Ocean Beach Clean-ups' })).toBe(false);
});

test('Sunset Dunes cleanups match by rotating meeting intersection', () => {
  const a = { ...market, title: 'Sunset Dunes Cleanup', location: 'Noriega (Noriega Sunset Lounge), Great Highway & Noriega Street' };
  const b = { ...market, title: 'Community Cleanup', location: 'Sunset Dunes at Noriega, 1800 Upper Great Highway' };
  expect(isLikelyDuplicate(a, b)).toBe(true);
  expect(isLikelyDuplicate(a, { ...b, location: 'Sunset Dunes at Taraval' })).toBe(false);
});

test('official concert calendar corrects 5 PM to 4:30 PM Pacific on November 1', () => {
  const a = { ...market, title: "Tchaikovsky's 1812 Overture with the SF Philharmonic", source_url: 'https://sunsetdunes.org/events/1812-orchestra-with-the-sf-philharmonic', start_time: '2026-11-02T01:00:00Z' };
  const b = { ...a, start_time: '2026-11-02T00:30:00Z', end_time: '2026-11-02T01:30:00Z', verified_calendar_times: true };
  expect(verifiedTimeUpdates(a, b).start_time).toBe('2026-11-02T00:30:00Z');
  expect(verifiedTimeUpdates(a, { ...b, verified_calendar_times: false })).toEqual({});
  expect(verifiedTimeUpdates(a, { ...b, source_url: 'https://example.com/' })).toEqual({});
});
describe('venue and cross-venue matching (live duplicates, December 2026)', () => {
  const day = { event_date: '2026-12-05' };
  test('same building under different spellings is one venue', () => {
    expect(sameVenue('SF County Fair Building', 'San Francisco County Fair Building')).toBe(true);
    expect(sameVenue('County Fair Building, 9th Ave & Lincoln Way', 'SF County Fair Building')).toBe(true);
    expect(sameVenue('Sunset Commons, 1600 Irving Street', 'Sunset Mercantile Emporium, 653 Irving St')).toBe(false);
    expect(sameVenue('Ortega Branch Library, 3223 Ortega St', 'Sunset Branch Library, 1305 18th Ave')).toBe(false);
  });
  test('holiday mercantile listed three ways collapses to one', () => {
    const result = dedupeEventList([
      { ...day, title: 'Sunset Holiday Mercantile', location: 'SF County Fair Building', start_time: '11:00' },
      { ...day, title: 'SF’s Sunset Holiday Mercantile 2026', location: 'San Francisco County Fair Building', start_time: '11:00' },
      { ...day, title: 'Sunset Holiday Mercantile', location: 'County Fair Building, 9th Ave & Lincoln Way', start_time: '11:00' },
    ]);
    expect(result.unique).toHaveLength(1);
  });
  test('a neighborhood-wide event listed under three addresses collapses to one', () => {
    const result = dedupeEventList([
      { ...day, title: '6th Annual Inner Sunset Holiday Stroll', location: 'Inner Sunset', start_time: '17:00' },
      { ...day, title: 'Inner Sunset Holiday Stroll', location: 'Inner Sunset Merchants Corridor', start_time: '17:00' },
      { ...day, title: 'Inner Sunset Holiday Stroll', location: 'Sunset Mercantile Emporium, 653 Irving St', start_time: '17:00' },
    ]);
    expect(result.unique).toHaveLength(1);
  });
  test('the same program at two different libraries stays two events', () => {
    const a = { ...day, title: 'Storytime: For Families', location: 'Sunset Branch Library, 1305 18th Ave', start_time: '10:30' };
    const b = { ...day, title: 'Storytime: For Families', location: 'Ortega Branch Library, 3223 Ortega St', start_time: '10:30' };
    expect(isLikelyDuplicate(a, b)).toBe(false);
  });
  test('similar titles at different venues and different times stay separate', () => {
    const a = { ...day, title: 'Inner Sunset Holiday Stroll', location: 'Inner Sunset', start_time: '17:00' };
    const b = { ...day, title: 'Inner Sunset Holiday Stroll Afterparty', location: 'The Riptide', start_time: '21:00' };
    expect(isLikelyDuplicate(a, b)).toBe(false);
  });
});
