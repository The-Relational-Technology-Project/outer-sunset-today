// Shared event identity helpers used by every ingest path (scraper, bulk import,
// add-events, submit-event) and the admin duplicate review tool.
//
// Duplicates used to slip through because the only check was an exact
// `title + event_date + location` string match. Titles and venue strings drift
// between sources, so the same event lands twice. These helpers canonicalize the
// venue, normalize the title, and compare fuzzily.

interface VenueAlias {
  canonical: string;
  patterns: RegExp[];
}

const VENUE_ALIASES: VenueAlias[] = [
  { canonical: 'Sealevel', patterns: [/sealevel/] },
  { canonical: 'Black Bird Bookstore', patterns: [/black\s*bird/, /blackbird/] },
  { canonical: 'Outer Village (1314 8th Ave)', patterns: [/outer\s*village/] },
  { canonical: 'Sunset Dunes', patterns: [/sunset\s*dunes/, /great\s*highway\s*park/] },
  { canonical: 'Ortega Library', patterns: [/ortega\s*(branch\s*)?library/] },
  { canonical: 'Richmond Library', patterns: [/richmond\s*(branch\s*)?library/] },
  { canonical: 'Java Beach Cafe', patterns: [/java\s*beach/] },
  { canonical: 'Outer Sunset Farmers Market', patterns: [/outer\s*sunset\s*farmer['’]?s?\s*market/, /37th\s*(?:ave|avenue).*ortega/, /1994\s*37th/] },
  { canonical: 'Inner Sunset Farmers Market', patterns: [/inner\s*sunset\s*farmers?\s*market/] },
  { canonical: 'Sunset Village (4114 Judah St)', patterns: [/sunset\s*village/, /4114\s*judah/] },
  { canonical: 'Case for Making', patterns: [/case\s*for\s*making/] },
  { canonical: 'Ocean Beach', patterns: [/^ocean\s*beach/] },
  { canonical: 'Far Out West Community Garden', patterns: [/far\s*out\s*west/] },
  { canonical: '4-Star Theater', patterns: [/4[-\s]?star/] },
  { canonical: 'Ocean Plant', patterns: [/ocean\s*plant/] },
  { canonical: 'Riptide', patterns: [/riptide/] },
  { canonical: 'Golden Gate Bandshell', patterns: [/bandshell/] },
  { canonical: 'SF Botanical Garden', patterns: [/botanical\s*garden/] },
  { canonical: 'Green Apple Books', patterns: [/green\s*apple/] },
  { canonical: 'Arizmendi Bakery', patterns: [/arizmendi/] },
  { canonical: 'McCoppin Square', patterns: [/mccoppin/] },
  { canonical: 'Earthfire Arts', patterns: [/earthfire/] },
  { canonical: 'County Fair Building', patterns: [/county\s*fair\s*(building|bldg)/, /hall\s*of\s*flowers/] },
  { canonical: 'Sunset Commons', patterns: [/sunset\s*commons/, /1600\s*irving/] },
  { canonical: 'Sunset Library', patterns: [/sunset\s*(branch\s*)?library/, /1305\s*18th/] },
  { canonical: 'Garden for the Environment', patterns: [/garden\s*for\s*the\s*environment/, /1590\s*7th/] },
];

/** Collapse a free-form location string onto a canonical venue name. */
export function canonicalVenue(location: string): string {
  const raw = (location || '').toLowerCase().trim().replace(/\s+/g, ' ');
  for (const alias of VENUE_ALIASES) {
    if (alias.patterns.some((p) => p.test(raw))) return alias.canonical;
  }
  // No alias: strip a trailing street address so "X, 4541 Irving St" === "X".
  const withoutAddress = raw.replace(/,\s*\d+.*$/, '').trim();
  return withoutAddress || raw;
}

/** Key used for grouping/comparison (lowercase canonical venue). */
export function venueKey(location: string): string {
  return canonicalVenue(location).toLowerCase();
}

// Words that say nothing about which venue a location string names.
const VENUE_NOISE = new Set([
  'the', 'a', 'at', 'of', 'and', 'in', 'on', 'near', 'between', 'corner', 'next', 'to',
  'sf', 'san', 'francisco', 'ca', 'california',
  'st', 'street', 'ave', 'avenue', 'blvd', 'way', 'dr', 'drive',
  'sunset', 'outer', 'inner', 'richmond', 'district', 'neighborhood',
  'branch', 'library', 'cafe', 'park', 'center', 'community', 'hall', 'room',
]);

function venueTokens(location: string): Set<string> {
  return new Set(
    (location || '').toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !VENUE_NOISE.has(w) && !/^9\d{4}$/.test(w)),
  );
}

/**
 * True when two location strings name the same place: the same canonical venue,
 * or enough distinctive words in common ("SF County Fair Building" and
 * "San Francisco County Fair Building", or a bare address and "Venue, address").
 */
export function sameVenue(aLocation: string, bLocation: string): boolean {
  if (venueKey(aLocation) === venueKey(bLocation)) return true;
  const a = venueTokens(aLocation);
  const b = venueTokens(bLocation);
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared >= 2 && shared / Math.min(a.size, b.size) >= 0.6;
}

function sharedTitleTokens(a: ComparableEvent, b: ComparableEvent): number {
  // Venue words stay in: for an event named after its area they are the title.
  const at = new Set(titleTokens(a.title));
  const bt = new Set(titleTokens(b.title));
  let shared = 0;
  for (const t of at) if (bt.has(t)) shared++;
  return shared;
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'at', 'in', 'on', 'of', 'for', 'with', 'to', 'by',
  'presents', 'present', 'night', 'event', 'sf', 'san', 'francisco', 'free',
  'weekly', 'monthly', 'annual', 'w', 'featuring', 'feat', 'sfs',
]);

/** Normalize a title into comparable tokens (venue name removed). */
export function titleTokens(title: string, location = ''): string[] {
  const venue = canonicalVenue(location).toLowerCase().replace(/\(.*?\)/g, '');
  let t = (title || '').toLowerCase();
  // Drop bracketed/starred admin markers like ***Cancelled***
  t = t.replace(/\*+/g, ' ').replace(/['’]/g, '');
  for (const word of venue.split(/[^a-z0-9]+/).filter((w) => w.length > 3)) {
    t = t.split(word).join(' ');
  }
  return t
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .map((w) => w.trim())
    .filter((w) => w.length > 1 && !STOPWORDS.has(w) && !/^20\d\d$/.test(w) && !/^\d+(st|nd|rd|th)$/.test(w))
    // Light plural stemming so "Games + Pie Night" matches "Game and Pie Night".
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

export function normalizeTitle(title: string, location = ''): string {
  return titleTokens(title, location).sort().join(' ');
}

/** Token overlap (Szymkiewicz–Simpson style) between two titles: 0..1. */
export function titleSimilarity(aTitle: string, bTitle: string, aLoc = '', bLoc = ''): number {
  const a = new Set(titleTokens(aTitle, aLoc));
  const b = new Set(titleTokens(bTitle, bLoc));
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  // Overlap coefficient: "Open Mic" vs "Poetry + Prose Open Mic" scores 1.0
  return shared / Math.min(a.size, b.size);
}

export interface ComparableEvent {
  title: string;
  location: string;
  event_date: string;
  start_time?: string | null;
  source_url?: string | null;
  verified_calendar_times?: boolean;
}

/** Recognize the regular market and its named celebration, not separate activities. */
export function normalizeEventIdentity<T extends ComparableEvent>(event: T): T {
  const title = event.title.toLowerCase().replace(/['’™®]/g, '').replace(/\s+/g, ' ').trim();
  const cleanup = /clean[\s-]?up/.test(title);
  if (cleanup && /surfrider/.test(title) && /^ocean beach\b/i.test(event.location)) {
    return { ...event, title: 'Surfrider Ocean Beach Cleanup', location: 'Ocean Beach' };
  }
  const dunesCleanup = cleanup && (/sunset dunes/.test(title) || /sunset dunes/.test(event.location.toLowerCase()) ||
    event.source_url === 'https://www.mobilize.us/civicjoyfund/event/757479/');
  if (dunesCleanup) {
    const intersection = /judah|noriega|taraval/i.exec(event.location)?.[0]?.toLowerCase();
    // Keep the rotating meeting locations distinct rather than merging all park events.
    if (intersection) return { ...event, title: 'Sunset Dunes Community Cleanup', location: `Sunset Dunes at ${intersection}` };
  }
  const regularMarket = /^(?:outer )?sunset farmers? market(?:\s*(?:&|and)\s*mercantile)?$/.test(title);
  const marketCelebration = /d[ií]a de los muertos/.test(title) &&
    /sunset|market/.test(title) && !/workshop|activity|class|spoon|calavera/.test(title);
  const knownLocation = venueKey(event.location) === 'outer sunset farmers market';
  const celebrationLocation = marketCelebration && /^sunset mercantile$/i.test(event.location.trim());
  let knownSource = false;
  try {
    const url = new URL(event.source_url || '');
    const host = url.hostname.replace(/^www\./, '');
    knownSource = (host === 'sunsetmercantilesf.com' && url.pathname === '/osfmm/') ||
      (host === 'sunsetboard.org' && url.pathname === '/listing/outer-sunset-farmers-market/') ||
      (host === 'sfsccd.org' && /^\/en\/other-sunset-community-events\/sunset-farmer-market-/.test(url.pathname));
  } catch { /* A missing source is not evidence of event identity. */ }
  if ((!regularMarket && !marketCelebration) || (!knownLocation && !knownSource && !celebrationLocation)) return event;
  return {
    ...event,
    title: marketCelebration
      ? 'Outer Sunset Farmers Market & Mercantile — Día de los Muertos'
      : 'Outer Sunset Farmers Market & Mercantile',
    location: 'Outer Sunset Farmers Market, 37th Avenue between Ortega and Quintara',
  };
}

function minutesOfDay(startTime?: string | null): number | null {
  if (!startTime) return null;
  // Accepts "HH:MM" or a full ISO timestamp with offset.
  const short = /^(\d{1,2}):(\d{2})$/.exec(startTime);
  if (short) return parseInt(short[1], 10) * 60 + parseInt(short[2], 10);
  const d = new Date(startTime);
  if (isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const h = parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10);
  const m = parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10);
  return h * 60 + m;
}

export const TIME_WINDOW_MINUTES = 90;
export const TITLE_MATCH_THRESHOLD = 0.7;
export const CROSS_VENUE_WINDOW_MINUTES = 15;
export const CROSS_VENUE_MIN_SHARED_WORDS = 3;
export const CROSS_VENUE_TITLE_THRESHOLD = 0.8;

/**
 * True when two events are almost certainly the same listing:
 * same date, same canonical venue, start times within 90 minutes,
 * and strongly overlapping normalized titles.
 */
export function isLikelyDuplicate(a: ComparableEvent, b: ComparableEvent): boolean {
  a = normalizeEventIdentity(a);
  b = normalizeEventIdentity(b);
  if (a.event_date !== b.event_date) return false;
  if (a.title === 'Sunset Dunes Community Cleanup' && b.title === a.title && a.location !== b.location) return false;

  const aMin = minutesOfDay(a.start_time);
  const bMin = minutesOfDay(b.start_time);

  if (!sameVenue(a.location, b.location)) {
    // Neighborhood-wide events (a holiday stroll, a street fair) get listed
    // under whichever address each source happens to print. Different venue
    // strings only count as one event when the start time agrees and the
    // titles share several distinctive words; two libraries each running
    // "Storytime: For Families" at 10:30 stay separate.
    // That only applies when one side names an area rather than an address
    // ("Inner Sunset", "Great Highway"). Two specific addresses are two places;
    // we don't guess that a publisher printed the wrong one.
    if (/\d/.test(a.location) && /\d/.test(b.location)) return false;
    if (aMin === null || bMin === null || Math.abs(aMin - bMin) > CROSS_VENUE_WINDOW_MINUTES) return false;
    return sharedTitleTokens(a, b) >= CROSS_VENUE_MIN_SHARED_WORDS &&
      titleSimilarity(a.title, b.title) >= CROSS_VENUE_TITLE_THRESHOLD;
  }

  if (aMin !== null && bMin !== null && Math.abs(aMin - bMin) > TIME_WINDOW_MINUTES) return false;

  // A market's named celebration replaces its routine listing for that day.
  const marketTitle = /^Outer Sunset Farmers Market & Mercantile(?: — Día de los Muertos)?$/;
  if (venueKey(a.location) === 'outer sunset farmers market' && marketTitle.test(a.title) && marketTitle.test(b.title)) return true;

  const exact = normalizeTitle(a.title, a.location) === normalizeTitle(b.title, b.location);
  if (exact) return true;

  return titleSimilarity(a.title, b.title, a.location, b.location) >= TITLE_MATCH_THRESHOLD;
}

/** Fields worth backfilling onto an existing row from a duplicate incoming one. */
export function backfillFields(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (typeof existing.title === 'string' && typeof existing.location === 'string' && typeof existing.event_date === 'string' &&
      typeof incoming.title === 'string' && typeof incoming.location === 'string' && typeof incoming.event_date === 'string') {
    const current = normalizeEventIdentity(existing as unknown as ComparableEvent);
    const next = normalizeEventIdentity(incoming as unknown as ComparableEvent);
    if (isLikelyDuplicate(current, next) && next.title === 'Outer Sunset Farmers Market & Mercantile — Día de los Muertos' && current.title !== next.title) {
      patch.title = next.title;
      patch.location = next.location;
      if (incoming.description) patch.description = incoming.description;
    }
  }
  for (const field of ['source_url', 'description', 'end_time']) {
    const current = existing[field];
    const next = incoming[field];
    if ((current === null || current === undefined || current === '') && next) {
      patch[field] = next;
    }
  }
  return patch;
}

/** Only a freshly parsed official calendar can overwrite existing nonempty times. */
export function verifiedTimeUpdates(existing: ComparableEvent & { end_time?: string | null }, incoming: ComparableEvent & { end_time?: string | null }): Record<string, unknown> {
  if (!incoming.verified_calendar_times || !incoming.source_url || existing.source_url !== incoming.source_url ||
      existing.event_date !== incoming.event_date || normalizeTitle(existing.title) !== normalizeTitle(incoming.title)) return {};
  const patch: Record<string, unknown> = {};
  if (incoming.start_time && existing.start_time !== incoming.start_time) patch.start_time = incoming.start_time;
  if (incoming.end_time && existing.end_time !== incoming.end_time) patch.end_time = incoming.end_time;
  return patch;
}

/** In-batch dedupe using the fuzzy matcher. */
export function dedupeEventList<T extends ComparableEvent>(events: T[]): { unique: T[]; dropped: number } {
  const unique: T[] = [];
  let dropped = 0;
  for (const raw of events) {
    const e = normalizeEventIdentity(raw);
    const match = unique.find((u) => isLikelyDuplicate(u, e));
    if (match) {
      dropped++;
      // Keep the richer record's optional fields.
      const patch = backfillFields(match as Record<string, unknown>, e as Record<string, unknown>);
      Object.assign(match, patch);
      continue;
    }
    unique.push(e);
  }
  return { unique, dropped };
}
