import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { addDays, normalizeClock, pacificOffset, pacificTimestamp, pacificToday } from './time';
import { checkExtractedEvents, normalizeEventType, parseJsonArray } from './extracted-events';
import { cleanBoardTitle, guessType, inCoverageArea } from './sunset-board';
import { parseSfplListing } from './sfpl';
import { eventSignals, htmlToText } from './page-text';
import { originalSource } from './public-events';

describe('Pacific time', () => {
  test('today is the neighborhood day, not the UTC day', () => {
    // 6:31am UTC on Dec 6 is still Saturday evening, Dec 5, in the Sunset.
    expect(pacificToday(new Date('2026-12-06T06:31:00Z'))).toBe('2026-12-05');
    expect(pacificToday(new Date('2026-12-06T08:00:00Z'))).toBe('2026-12-06');
  });
  test('offset follows daylight saving', () => {
    expect(pacificOffset('2026-12-06')).toBe('-08:00');
    expect(pacificOffset('2026-07-04')).toBe('-07:00');
    expect(pacificTimestamp('2026-07-04', '19:00')).toBe('2026-07-04T19:00:00-07:00');
    // A 7pm flyer must land at 7pm Pacific, i.e. 3am UTC the next day in winter.
    expect(new Date(pacificTimestamp('2026-12-06', '19:00')).toISOString()).toBe('2026-12-07T03:00:00.000Z');
  });
  test('clock times', () => {
    expect(normalizeClock('9:30')).toBe('09:30');
    expect(normalizeClock('19:00:00')).toBe('19:00');
    expect(normalizeClock('7pm')).toBeNull();
    expect(normalizeClock(null)).toBeNull();
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
  });
});

describe('checks on AI-read events', () => {
  const base = { title: 'Open Mic', location: 'Java Beach Cafe', event_date: '2026-12-10', start_time: '19:00', event_type: 'music' };
  test('keeps a clean event and normalizes it', () => {
    const { events } = checkExtractedEvents([{ ...base, start_time: '7:00', end_time: '21:00', event_type: 'arts' }], '2026-12-06', '2026-12-27');
    expect(events).toHaveLength(1);
    expect(events[0].start_time).toBe('07:00');
    expect(events[0].event_type).toBe('art');
  });
  test('rejects what cannot be trusted', () => {
    const { events, rejected } = checkExtractedEvents([
      { ...base, start_time: null },
      { ...base, event_date: '2026-12-27' },
      { ...base, event_date: '2026-12-05' },
      { ...base, event_date: 'next Tuesday' },
      { ...base, title: '' },
      { ...base, location: '' },
      'not an event',
    ], '2026-12-06', '2026-12-27');
    expect(events).toHaveLength(0);
    expect(rejected).toHaveLength(6);
  });
  test('holds odd-looking times for a person instead of publishing', () => {
    const { events } = checkExtractedEvents([{ ...base, start_time: '03:00' }, { ...base, end_time: '18:00' }], '2026-12-06', '2026-12-27');
    expect(events[0].status).toBe('pending');
    expect(events[1].status).toBeUndefined();
    expect(events[1].end_time).toBeUndefined(); // an end before the start is dropped, the event kept
  });
  test('parses model replies', () => {
    expect(parseJsonArray('```json\n[{"a":1}]\n```')).toEqual([{ a: 1 }]);
    expect(parseJsonArray('Here you go: [1, 2] hope that helps')).toEqual([1, 2]);
    expect(parseJsonArray('no events')).toEqual([]);
    expect(normalizeEventType('Sports')).toBe('outdoor');
  });
});

describe('Sunset Board', () => {
  test('the part after the dash is fine print unless the prefix names a series', () => {
    expect(cleanBoardTitle('Sunset Holiday Mercantile — Saturday').title).toBe('Sunset Holiday Mercantile');
    expect(cleanBoardTitle('Pop-Up Party: Bright Moments × Sunset Variety — Lineup: Restriction Kitchen, Lately').title).toBe('Pop-Up Party: Bright Moments × Sunset Variety');
    expect(cleanBoardTitle('Hollow Minds, Taifa Nia & Caddywish — Doors 6:30 pm').title).toBe('Hollow Minds, Taifa Nia & Caddywish');
    expect(cleanBoardTitle('Ohana Flow — Every Tue & Thu').title).toBe('Ohana Flow');
    expect(cleanBoardTitle('Stuffie Sleepover — Drop off stuffies').title).toBe('Stuffie Sleepover');
    expect(cleanBoardTitle('Movies in McCoppin 2026 — Bad Guys 2')).toEqual({ title: 'Bad Guys 2', umbrella: true });
    expect(cleanBoardTitle('Sunset Run Club').title).toBe('Sunset Run Club');
  });
  test('category comes from the event, not the venue name or a word fragment', () => {
    expect(guessType('Friends Film Fest A night of short films at Sunset Village Music Hall')).toBe('art');
    expect(guessType('Holiday Party Come celebrate, starts at 6')).toBe('community');
    expect(guessType('Singer-Songwriters at Sunset Village Music Hall')).toBe('music');
    expect(guessType('WAVEZ a night of live electronic music')).toBe('music');
    expect(guessType('Sunset Run Club')).toBe('wellness');
    expect(guessType('Outer Sunset Farmers Market & Mercantile')).toBe('market');
    expect(guessType('Movies in McCoppin family movie night')).toBe('family');
  });
  test('coverage area knows the beach end of the neighborhood', () => {
    expect(inCoverageArea('Java Beach Cafe, 1396 La Playa St, San Francisco, CA')).toBe(true);
    expect(inCoverageArea('Piedmont Piano Co, 1728 San Pablo Ave, Oakland, CA')).toBe(false);
    expect(inCoverageArea('Castro, San Francisco, Castro St')).toBe(false);
  });
});

describe('library listings', () => {
  const html = readFileSync(join(import.meta.dir, 'fixtures/sfpl-listing.html'), 'utf8');
  const source = { name: 'Ortega Library', url: 'https://sfpl.org/events?field_event_location_target_id=46', location: 'Ortega Library, 3223 Ortega St' };
  test('reads exact afternoon times from the page, through nested markup', () => {
    const { all, events } = parseSfplListing(html, source, '2026-12-06', '2026-12-27');
    expect(all).toBe(3);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      title: 'Social: Puppy Dog Tales',
      event_date: '2026-12-06',
      start_time: '13:30', // printed as "1:30", which is not 1:30am
      end_time: '14:00',
      event_type: 'family',
      source_url: 'https://sfpl.org/events/2026/12/06/social-puppy-dog-tales',
    });
  });
  test('respects the import window', () => {
    expect(parseSfplListing(html, source, '2026-12-07', '2026-12-08').events.every((e) => e.event_date === '2026-12-07')).toBe(true);
  });
});

describe('reading pages directly', () => {
  test('keeps visible text and structured event data, drops scripts', () => {
    const text = htmlToText('<html><head><title>x</title><script>var a=1</script></head><body><h1>Trivia Night</h1><p>Dec 9 at 7pm &amp; again Dec 16</p><script type="application/ld+json">{"@type":"Event","startDate":"2026-12-09T19:00"}</script></body></html>');
    expect(text).toContain('Trivia Night\nDec 9 at 7pm & again Dec 16');
    expect(text).toContain('"startDate":"2026-12-09T19:00"');
    expect(text).not.toContain('var a=1');
    expect(eventSignals(text)).toBeGreaterThanOrEqual(3);
    expect(eventSignals('Welcome to our shop. Subscribe to our newsletter.')).toBe(0);
  });
});

describe('feed attribution', () => {
  test('names the original publisher', () => {
    expect(originalSource('https://sunsetboard.org/listing/holiday-jamboree/')).toEqual({ name: 'Sunset Board', domain: 'sunsetboard.org', url: 'https://sunsetboard.org/listing/holiday-jamboree/' });
    expect(originalSource('https://www.example.org/e/1')?.name).toBe('example.org');
    expect(originalSource('https://outersunset.today/calendar')).toBeNull();
    expect(originalSource(null)).toBeNull();
    expect(originalSource('not a url')).toBeNull();
  });
});
