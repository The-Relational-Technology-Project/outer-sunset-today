import "https://deno.land/x/xhr@0.1.0/mod.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { dedupeEventList, venueKey } from "../_shared/event-identity.ts";
import { fetchSunsetBoard } from "../_shared/sunset-board.ts";
import { fetchDearCrisis } from "../_shared/dear-crisis.ts";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { FIRECRAWL_V2, readFirecrawlResponse } from "../_shared/firecrawl.ts";
import { fetchArizmendiMenus } from "../_shared/arizmendi.ts";
import { addDays, pacificToday } from "../_shared/time.ts";
import { eventSignals, fetchPageText } from "../_shared/page-text.ts";
import { checkExtractedEvents, parseJsonArray } from "../_shared/extracted-events.ts";
import { aiConfigured, chat } from "../_shared/ai.ts";
import { fetchSfplBranch } from "../_shared/sfpl.ts";

// How far ahead each run looks. The run is safe to repeat (duplicates are
// matched, existing rows only gain missing fields), so it can run daily: new
// listings appear within a day, and the feed always reaches three weeks out.
const HORIZON_DAYS = 21;
// Pacific weekdays on which venue pages (Firecrawl + AI) are read.
const PAGE_DAYS = ['Sun', 'Wed'];

// Keep any single venue from dominating a week. Distinct program titles are
// kept first (spread across days), then repeats of the same recurring class.
function capPerVenue<T extends { title: string; location: string; event_date: string }>(
  events: T[],
  maxPerWeek: number,
  windowStart: string,
): T[] {
  const start = new Date(`${windowStart}T12:00:00Z`).getTime();
  const byVenueWeek = new Map<string, T[]>();
  for (const e of events) {
    const week = Math.floor((new Date(`${e.event_date}T12:00:00Z`).getTime() - start) / (7 * 86400000));
    const k = `${venueKey(e.location || '')}|${week}`;
    if (!byVenueWeek.has(k)) byVenueWeek.set(k, []);
    byVenueWeek.get(k)?.push(e);
  }

  const kept: T[] = [];
  for (const [, list] of byVenueWeek) {
    if (list.length <= maxPerWeek) {
      kept.push(...list);
      continue;
    }
    const sorted = [...list].sort((a, b) => a.event_date.localeCompare(b.event_date));
    const seenTitles = new Set<string>();
    const firsts: T[] = [];
    const repeats: T[] = [];
    for (const e of sorted) {
      const t = (e.title || '').toLowerCase().trim();
      if (seenTitles.has(t)) repeats.push(e);
      else { seenTitles.add(t); firsts.push(e); }
    }
    kept.push(...[...firsts, ...repeats].slice(0, maxPerWeek));
  }
  return kept;
}

// Source configurations - split into primary (fast) and secondary (additional) batches.
// `direct: true` marks pages whose listing is in the plain HTML: we read those
// ourselves and only fall back to the Firecrawl renderer when that comes back
// thin or yields no events. Pages that build their listing in the browser, or
// refuse automated fetches, still go through Firecrawl.
interface PageSource { name: string; url: string; direct?: boolean }

// PRIMARY: High-priority sources that consistently have events
const PRIMARY_EVENT_PAGES: PageSource[] = [
  { name: "Richmond Sunset News Announcements", url: "https://richmondsunsetnews.com/" },
  { name: "Civic Joy Fund Cleanups", url: "https://www.mobilize.us/civicjoyfund/" },
  { name: "Blackbird Cafe", url: "https://blackbirdsf.com/pages/events" },
  { name: "Sealevel Studio", url: "https://sealevelsf.com/pages/events" },
  { name: "Outer Village", url: "https://www.outervillagesf.com/book-a-class" },
  { name: "Inner Sunset Park Neighbors", url: "https://www.inner-sunset.org/events-2/", direct: true },
];

// Sources that only list their own venue. Location is forced to this value
// after AI extraction so it can't be hallucinated.
const VENUE_LOCKED_SOURCES: Record<string, string> = {
  "Sealevel Studio": "Sealevel",
  "Outer Village": "Outer Village (1314 8th Ave)",
  "Blackbird Cafe": "Black Bird Bookstore",
};

// SFPL branch listings are server-rendered and carry exact machine-readable
// times, so they are parsed directly (see _shared/sfpl.ts), never through AI.
// 46 = Ortega, 57 = Richmond.
const SFPL_SOURCES = [
  {
    name: "Ortega Library",
    url: "https://sfpl.org/events?field_event_location_target_id=46",
    location: "Ortega Library, 3223 Ortega St",
  },
  {
    name: "Richmond Library",
    url: "https://sfpl.org/events?field_event_location_target_id=57",
    location: "Richmond Library, 351 9th Ave",
  },
];

// iCal sources - parsed directly, no AI, no truncation. For Squarespace, the
// page-level `?format=ical` returns HTML, but each individual event exposes a
// real .ics at `/events/<slug>?format=ical`. We discover those links from the
// events listing page, then fetch each ical in parallel.
const ICAL_SOURCES = [
  {
    name: "Sunset Dunes Park",
    type: "squarespace-discovery" as const,
    listUrl: "https://sunsetdunes.org/events/",
    origin: "https://sunsetdunes.org",
    defaultLocation: "Sunset Dunes",
    defaultEventType: "outdoor",
  },
  {
    name: "Far Out West Community",
    type: "squarespace-discovery" as const,
    listUrl: "https://www.faroutwestcommunity.org/event-calendar",
    origin: "https://www.faroutwestcommunity.org",
    defaultLocation: "Far Out West Community Garden, 43rd Avenue",
    defaultEventType: "community",
  },
];

// SECONDARY: Additional sources, run after primary completes
const SECONDARY_EVENT_PAGES: PageSource[] = [
  { name: "Outer Sunset Neighbors", url: "https://sunsetneighbors.org/events/" },
  { name: "Java Beach Cafe", url: "https://www.javabeachcafe.com/events" },
  { name: "Ocean Plant", url: "https://www.oceanplantsf.com/events" },
  { name: "Case for Making", url: "https://caseformaking.com/pages/cfm-art-room" },
  { name: "Sunset Commons", url: "https://www.eventbrite.com/o/sunset-commons-91470249863", direct: true },
  { name: "Sunset Mercantile", url: "https://sunsetmercantilesf.com/", direct: true },
  { name: "4-Star Theater Popcorn Palace", url: "https://4-star-movies.com/popcorn-palace" },
  { name: "Dance Garden SF", url: "https://www.dancegardensf.com/" },
  { name: "SF Nature Education", url: "https://www.sfnature.org/" },
  { name: "VolunTracker Volunteer Shifts", url: "https://voluntracker-embed-seven.vercel.app/" },
  { name: "Green Apple Books on the Park", url: "https://www.greenapplebooks.com/events" },
  { name: "Sunset Social Club (4114 Judah St)", url: "https://luma.com/sunsetsocialclub" },
  { name: "Sunset Social Club", url: "https://sunsetsocialclub.org/" },
];


// Web searches used to run here too (farmers market, Funcheap). They are gone:
// a search result is the least reliable thing to hand a model, and the market
// already arrives as structured data from Sunset Board.

// Import window: today (Pacific) through HORIZON_DAYS ahead. `weekEnd` is
// exclusive everywhere (structured feeds, AI checks), so no source sees a
// different range than another.
function getDateRange(days = HORIZON_DAYS): { weekStart: string; weekEnd: string; lastDay: string } {
  const weekStart = pacificToday();
  const weekEnd = addDays(weekStart, days);
  return { weekStart, weekEnd, lastDay: addDays(weekEnd, -1) };
}

// Scrape a single URL using Firecrawl
async function scrapeUrl(url: string, apiKey: string, waitFor = 3000, formats: string[] = ['markdown']): Promise<string | null> {
  try {
    console.log(`Scraping: ${url} (waitFor: ${waitFor}ms, formats: ${formats.join(',')})`);
    const response = await fetch(`${FIRECRAWL_V2}/scrape`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url,
        formats,
        onlyMainContent: true,
        waitFor,
      }),
    });

    const data = await readFirecrawlResponse(response);
    // Prefer HTML for pages with JS-rendered content (like Arizmendi calendar)
    const html = data.data?.html || data.html;
    const markdown = data.data?.markdown || data.markdown;
    return html || markdown || null;
  } catch (error) {
    console.error(`Error scraping ${url}:`, error);
    return null;
  }
}

// Extract EVENTS with AI — called per-source so individual venues don't get
// drowned out in a giant aggregate prompt, and so relative dates ("Today",
// "Tomorrow") can be anchored to the actual scrape date.
async function extractEventsWithAI(
  content: string,
  weekStart: string,
  weekEnd: string,
  sourceName = 'mixed',
  sourceUrl = ''
): Promise<any[]> {
  try {
    if (!aiConfigured()) {
      console.error('No AI key configured');
      return [];
    }

    // Pacific-time "today" for relative-date resolution (Eventbrite uses
    // "Today • 7:00 PM" / "Tomorrow" instead of absolute dates).
    const todayPT = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date()); // YYYY-MM-DD

    // Per-source hints help with quirky calendar formats.
    const sourceHints: Record<string, string> = {
      'Blackbird Cafe':
        'Layout pattern: a day-of-month number (e.g. "17") on one line, then "Jun" on the next, then later "Wed, 17 Jun" followed by a time range and a "### Event Title". Pair each title with the nearest preceding date/time block. Capture ALL events in range, even if multiple events share the same date. Default location is "Black Bird Bookstore".',
      'Sunset Commons':
        'This is an Eventbrite organizer page. Dates appear as "Today • 7:00 PM", "Tomorrow • ...", or "Sat, Jun 14 • ...". Resolve "Today" to the SCRAPE DATE below and "Tomorrow" to scrape date + 1 day. Default location is "Sunset Commons, 1600 Irving St". A "Sales Ended" badge does NOT mean the event is over — only skip if the event_date itself is outside the date range.',
      'Outer Sunset Farmers Market':
        'The Outer Sunset Farmers Market & Mercantile happens ONLY on SUNDAYS at 37th Avenue between Ortega and Quintara. Extract the current hours from the official source (currently 09:00–14:00 Pacific); do not invent hours. Never emit it on another weekday. Emit exactly ONE entry per Sunday in range; include any market-wide celebration in that entry rather than as another market listing. Drop trademark symbols from the title.',
      'VolunTracker Volunteer Shifts':
        'This is a citywide volunteer-shift aggregator table with columns TIME / EVENT / ORGANIZATION / AREA / CATEGORY, grouped under date headings like "August 12". ONLY return rows whose AREA is one of: Outer Sunset, Inner Sunset, Outer Richmond, Ocean Beach, Sunset Dunes, Noriega Sunset Lounge. Discard every other area (Tenderloin, SoMa, Mission, Parkside, Golden Gate Park, Inner Richmond, etc.). Title format: "<EVENT> — <ORGANIZATION>" (skip the dash if the org name is already in the event name). Use the AREA as the location, event_type "volunteer", and a short description naming the organization.',
      'Green Apple Books on the Park':
        'Green Apple lists author events for several stores. ONLY keep events whose entry is prefixed "9th Ave:" (Books on the Park, 1231 9th Ave, Inner Sunset) or "Clement:" (Outer Richmond). SKIP anything marked "Offsite:" or "SOLD OUT". Entries look like "Sep 28 9th Ave: Diana Kapp with Heather Knight" with the time given in the description ("at 7pm"). Strip the "9th Ave:" / "Clement:" prefix from the title. Location is "Green Apple Books on the Park, 1231 9th Ave" for 9th Ave events and "Green Apple Books, 506 Clement St" for Clement events. event_type is "art".',
    };
    const hint = sourceHints[sourceName.replace(/ \(search\)$/, '')] || '';

    const prompt = `You are extracting EVENTS from web content for the Outer Sunset, Outer Richmond, and Inner Sunset neighborhoods of San Francisco.

SOURCE: ${sourceName}${sourceUrl ? ` (${sourceUrl})` : ''}
SCRAPE DATE (Pacific Time): ${todayPT}
DATE RANGE (only return events whose date falls inside, both ends included): ${weekStart} to ${addDays(weekEnd, -1)}
CURRENT YEAR: ${todayPT.slice(0, 4)}

${hint ? `SOURCE-SPECIFIC HINT: ${hint}\n` : ''}For each EVENT, extract:
- title: Event name (clean, concise)
- location: The venue named in the content for THIS event. Never guess or borrow a venue from another source; if the content names none, use the source's own venue. (Write "Sealevel", not "Sealevel Studio".)
- event_date: YYYY-MM-DD format (resolve "Today"/"Tomorrow" using the SCRAPE DATE above)
- start_time: HH:MM (24-hour, Pacific Time), exactly as the content states it. If the content gives no start time for an event, set start_time to null. Never guess or fill in a typical time.
- end_time: HH:MM if available (optional)
- description: 1-2 sentence description
- event_type: One of: community, food, music, wellness, outdoor, art, family, market, volunteer

IMPORTANT:
- Skip any events outside the date range
- Skip duplicates within this source
- Use 24-hour time format (e.g., 14:00 not 2pm)
- For recurring events described by weekday (e.g. "every Sunday", "Wednesdays 6pm"), the event_date you emit MUST fall on that exact weekday. Double-check the day-of-week of event_date before returning it — never place a "Sunday" event on a Monday.
- Be exhaustive: do not summarize. Return every distinct event in range, even small ones.

Return ONLY valid JSON array (no markdown, no explanation):
[{"title": "...", "location": "...", "event_date": "YYYY-MM-DD", ...}, ...]

If no events found, return: []

CONTENT TO ANALYZE:
${content}`;

    console.log(`Calling AI for event extraction [${sourceName}, ${content.length} chars]...`);

    const { text: reply } = await chat([
      { role: 'system', content: 'You extract events from web content. Always respond with valid JSON array only.' },
      { role: 'user', content: prompt },
    ], { temperature: 0.1, max_tokens: 16000 });
    const parsed = parseJsonArray(reply || '[]');
    // Nothing a model returns is trusted as-is: dates must fall in the window,
    // times must be real clock times, and odd-looking ones wait for a person.
    const { events, rejected } = checkExtractedEvents(parsed, weekStart, weekEnd);
    console.log(`AI extracted [${sourceName}]: ${events.length} events kept, ${rejected.length} rejected`);
    if (rejected.length) console.log(`Rejected [${sourceName}]:`, JSON.stringify(rejected.slice(0, 20)));
    // Single-venue sources: the venue comes from the source, never from the AI.
    // (The AI used to copy the prompt's "Sealevel" example onto Outer Village classes.)
    const locked = VENUE_LOCKED_SOURCES[sourceName];
    if (locked) for (const e of events) e.location = locked;
    return events;
  } catch (error) {
    console.error(`Error in AI event extraction [${sourceName}]:`, error);
    return [];
  }
}

// Extract PIZZA MENUS with AI - dedicated function for reliable extraction
// Import to database via bulk-import-events
async function importToDatabase(events: any[], menus: any[]): Promise<any> {
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const importApiKey = Deno.env.get('IMPORT_API_KEY')!;
    
    console.log(`Importing ${events.length} events and ${menus.length} menus...`);
    
    const response = await fetch(`${supabaseUrl}/functions/v1/bulk-import-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        api_key: importApiKey,
        events,
        menus,
      }),
    });

    const result = await response.json();
    console.log('Import result:', JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    console.error('Error importing to database:', error);
    return { error: error instanceof Error ? error.message : 'Import failed' };
  }
}

// Send notification email
async function sendNotificationEmail(
  results: any,
  weekStart: string,
  weekEnd: string,
  pizzaStatus?: string,
  sourceBreakdown?: { name: string; count: number }[]
): Promise<void> {
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;

    const eventsInserted = results.events?.inserted || 0;
    const eventsSkipped = results.events?.skipped || 0;
    const eventsPending = results.events?.pending || 0;
    const menusInserted = results.menus?.inserted || 0;
    const menusUpdated = results.menus?.updated || 0;
    const errors = [
      ...(results.events?.errors || []),
      ...(results.menus?.errors || [])
    ];

    const breakdownHtml = sourceBreakdown && sourceBreakdown.length > 0
      ? `<h3>Per-source extraction</h3>
         <ul>
           ${sourceBreakdown
             .slice()
             .sort((a, b) => b.count - a.count)
             .map(s => `<li${s.count === 0 ? ' style="color:#b00"' : ''}>${s.name}: <strong>${s.count}</strong>${s.count === 0 ? ' ⚠️ no events extracted' : ''}</li>`)
             .join('')}
         </ul>`
      : '';

    const html = `
      <h2>Event Import Complete</h2>
      <p><strong>Date Range:</strong> ${weekStart} to ${weekEnd}</p>

      <h3>Summary</h3>
      <ul>
        <li>Events added: <strong>${eventsInserted}</strong></li>
        <li>Events already listed (matched, not added twice): ${eventsSkipped}</li>
        <li${eventsPending > 0 ? ' style="color:#b00"' : ''}>Held for your review (odd-looking times): <strong>${eventsPending}</strong></li>
        <li>Pizza menus inserted: <strong>${menusInserted}</strong></li>
        <li>Pizza menus updated: ${menusUpdated}</li>
      </ul>

      ${breakdownHtml}

      ${pizzaStatus ? `<p><strong>Pizza scrape status:</strong> ${pizzaStatus}</p>` : ''}
      ${errors.length > 0 ? `
        <h3>⚠️ Errors</h3>
        <ul>
          ${errors.map((e: string) => `<li>${e}</li>`).join('')}
        </ul>
      ` : ''}

      <p><a href="https://outersunset.today/calendar">View Calendar</a> · <a href="https://outersunset.today/admin">Review pending and duplicates</a></p>
    `;

    await fetch(`${supabaseUrl}/functions/v1/send-notification-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'import',
        data: { subject: `Event import: ${eventsInserted} new events, ${menusInserted + menusUpdated} menus`, html }
      }),
    });
    
    console.log('Notification email sent');
  } catch (error) {
    console.error('Error sending notification:', error);
  }
}

// Read each page: directly when the source is marked `direct` and the text
// looks like a listing, otherwise through Firecrawl (when a key is configured).
async function readPages(
  sources: PageSource[],
  apiKey: string | undefined,
  waitFor = 3000,
): Promise<{ name: string; url: string; content: string | null; via: 'direct' | 'firecrawl' | 'none' }[]> {
  return await Promise.all(
    sources.map(async (source) => {
      if (source.direct) {
        const text = await fetchPageText(source.url);
        if (text && eventSignals(text) >= 2) {
          return { name: source.name, url: source.url, content: text, via: 'direct' as const };
        }
      }
      if (!apiKey) return { name: source.name, url: source.url, content: null, via: 'none' as const };
      const content = await scrapeUrl(source.url, apiKey, waitFor);
      return { name: source.name, url: source.url, content, via: content ? 'firecrawl' as const : 'none' as const };
    })
  );
}

// --- iCal (RFC 5545) support ---------------------------------------------------

// Unfold RFC 5545 line continuations: lines beginning with a space or tab
// continue the previous line.
function unfoldIcal(raw: string): string[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out;
}

// Unescape RFC 5545 text values (\n, \, ,, ;)
function unescapeIcalText(v: string): string {
  return v
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

// Parse a DTSTART/DTEND value. Returns { date: 'YYYY-MM-DD', time: 'HH:MM' | null }
// in America/Los_Angeles. Handles:
//   DTSTART;VALUE=DATE:20260524
//   DTSTART;TZID=America/Los_Angeles:20260524T090000
//   DTSTART:20260524T160000Z   (UTC -> convert to LA)
function parseIcalDateTime(rawKey: string, value: string): { date: string; time: string | null } | null {
  const params = rawKey.split(';').slice(1).reduce<Record<string, string>>((acc, p) => {
    const [k, v] = p.split('=');
    if (k && v) acc[k.toUpperCase()] = v;
    return acc;
  }, {});

  // Date-only
  if (params.VALUE === 'DATE' || /^\d{8}$/.test(value)) {
    const m = value.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (!m) return null;
    return { date: `${m[1]}-${m[2]}-${m[3]}`, time: null };
  }

  const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const [, y, mo, d, hh, mm, _ss, z] = m;

  // If UTC, convert to America/Los_Angeles via Intl
  if (z === 'Z') {
    const utc = new Date(`${y}-${mo}-${d}T${hh}:${mm}:00Z`);
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(utc).map(p => [p.type, p.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  }

  // Floating or TZID=America/Los_Angeles → treat as Pacific local (matches our standard)
  return { date: `${y}-${mo}-${d}`, time: `${hh}:${mm}` };
}

// Parse an iCal feed into structured events for our import format.
function parseIcalFeed(
  ics: string,
  source: { name: string; defaultLocation?: string; defaultEventType?: string; listUrl?: string }
): any[] {
  const lines = unfoldIcal(ics);
  const events: any[] = [];
  let cur: Record<string, string> | null = null;
  let curKeys: Record<string, string> | null = null;

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = {}; curKeys = {}; continue; }
    if (line === 'END:VEVENT') {
      if (cur && curKeys) {
        const start = cur.DTSTART ? parseIcalDateTime(curKeys.DTSTART, cur.DTSTART) : null;
        const end = cur.DTEND ? parseIcalDateTime(curKeys.DTEND, cur.DTEND) : null;
        if (start && cur.SUMMARY) {
          events.push({
            title: unescapeIcalText(cur.SUMMARY),
            location: cur.LOCATION ? unescapeIcalText(cur.LOCATION) : (source.defaultLocation || ''),
            event_date: start.date,
            start_time: start.time || '09:00',
            end_time: end?.time || undefined,
            description: cur.DESCRIPTION ? unescapeIcalText(cur.DESCRIPTION).slice(0, 500) : undefined,
            event_type: source.defaultEventType || 'community',
            source_url: cur.URL ? unescapeIcalText(cur.URL) : (source.listUrl || undefined),
            verified_calendar_times: true,
          });
        }
      }
      cur = null; curKeys = null;
      continue;
    }
    if (!cur || !curKeys) continue;

    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const rawKey = line.slice(0, idx);
    const value = line.slice(idx + 1);
    const baseKey = rawKey.split(';')[0].toUpperCase();
    cur[baseKey] = value;
    curKeys[baseKey] = rawKey;
  }

  return events;
}


async function fetchIcalSource(
  source: {
    name: string;
    type: "squarespace-discovery";
    listUrl: string;
    origin: string;
    defaultLocation?: string;
    defaultEventType?: string;
  },
  weekStart: string,
  weekEnd: string
): Promise<{ name: string; events: any[]; success: boolean }> {
  try {
    console.log(`Discovering iCal links: ${source.listUrl}`);
    const listRes = await fetch(source.listUrl, {
      headers: { 'User-Agent': 'OuterSunsetToday/1.0 (outersunset.today)' },
    });
    if (!listRes.ok) {
      console.error(`iCal listing fetch failed ${source.name}: ${listRes.status}`);
      return { name: source.name, events: [], success: false };
    }
    const html = await listRes.text();

    // Extract unique per-event iCal paths from the listing page.
    // Squarespace names the collection after the page ("/events/...",
    // "/event-calendar/..."), so match any site-relative per-event iCal link.
    const paths = Array.from(html.matchAll(/href="(\/[a-z0-9-]+\/[^"?#]+\?format=ical)"/gi))
      .map(m => m[1]);
    const uniquePaths = Array.from(new Set(paths)).slice(0, 80); // safety cap
    console.log(`iCal ${source.name}: discovered ${uniquePaths.length} event links`);

    if (uniquePaths.length === 0) {
      return { name: source.name, events: [], success: false };
    }

    // Fetch each event's ical in parallel.
    const fetched = await Promise.all(uniquePaths.map(async (p) => {
      try {
        const r = await fetch(source.origin + p, {
          headers: { 'User-Agent': 'OuterSunsetToday/1.0 (outersunset.today)' },
        });
        if (!r.ok) return '';
        return await r.text();
      } catch { return ''; }
    }));

    const all: any[] = [];
    for (const [index, ics] of fetched.entries()) {
      if (ics && ics.includes('BEGIN:VEVENT')) {
        const eventPath = uniquePaths[index];
        if (!eventPath) continue;
        const eventUrl = source.origin + eventPath.replace(/\?format=ical$/, '');
        all.push(...parseIcalFeed(ics, source).map((event) => ({ ...event, source_url: eventUrl })));
      }
    }

    const inRange = all.filter(e => e.event_date >= weekStart && e.event_date < weekEnd);
    console.log(`iCal ${source.name}: parsed ${all.length}, in-range ${inRange.length}`);
    return { name: source.name, events: inRange, success: true };
  } catch (err) {
    console.error(`iCal error ${source.name}:`, err);
    return { name: source.name, events: [], success: false };
  }
}

// --- Run-wide dedupe ----------------------------------------------------------
// Uses the shared fuzzy matcher (canonical venue + date + start-time window +
// normalized title overlap) so the same event coming from an iCal feed, a
// scraped venue page and a search result collapses into one listing.
function dedupeEvents(events: any[]): { unique: any[]; dropped: number } {
  return dedupeEventList(events);
}


serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  console.log('=== Event Scraper Started ===');

  try {
    // Firecrawl is now a fallback renderer, not a requirement: without a key
    // the structured feeds and directly readable pages still import.
    const firecrawlApiKey = Deno.env.get('FIRECRAWL_API_KEY') || undefined;
    if (!firecrawlApiKey) console.warn('FIRECRAWL_API_KEY not configured: browser-rendered pages will be skipped');

    // Optional ?days=N (1-35) for a one-off shorter or longer window.
    const daysParam = parseInt(new URL(req.url).searchParams.get('days') || '', 10);
    const days = Number.isFinite(daysParam) && daysParam >= 1 && daysParam <= 35 ? daysParam : HORIZON_DAYS;
    const { weekStart, weekEnd, lastDay } = getDateRange(days);
    console.log(`Import window: ${weekStart} through ${lastDay} (${days} days)`);

    // Feeds (iCal, Sunset Board, library, pizza) are free to read and run
    // every time. Venue pages cost scraping credits and an AI call each, and
    // change slowly, so on a daily schedule they are read on Sundays and
    // Wednesdays only. ?pages=all forces them, ?pages=none skips them.
    const pagesParam = new URL(req.url).searchParams.get('pages');
    const weekdayPT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short' }).format(new Date());
    const readVenuePages = pagesParam === 'all' || (pagesParam !== 'none' && PAGE_DAYS.includes(weekdayPT));
    console.log(`Venue pages: ${readVenuePages ? 'reading' : `skipped today (${weekdayPT})`}`);

    let pizzaError: string | undefined;
    const sourceResults: { name: string; success: boolean; via?: string }[] = [];

    const fetchPizza = async () => {
      try {
        return await fetchArizmendiMenus(weekStart, weekEnd);
      } catch (error) {
        pizzaError = error instanceof Error ? error.message : 'Pizza calendar fetch failed';
        console.error(pizzaError);
        return [];
      }
    };

    console.log('--- Reading sources ---');
    const [primaryPages, pizzaResults, icalResults, sfplResults, boardResult, dearCrisisResult] = await Promise.all([
      readVenuePages ? readPages(PRIMARY_EVENT_PAGES, firecrawlApiKey, 2000) : Promise.resolve([]),
      fetchPizza(),
      Promise.all(ICAL_SOURCES.map(s => fetchIcalSource(s, weekStart, weekEnd))),
      Promise.all(SFPL_SOURCES.map(s => fetchSfplBranch(s, weekStart, weekEnd))),
      // Sunset Board: scanned neighborhood flyers via its iCal feed (no AI).
      fetchSunsetBoard(weekStart, weekEnd),
      // Dear Crisis Sunset aggregator feed (filtered, no AI).
      fetchDearCrisis(weekStart, weekEnd),
    ]);

    // Structured sources: parsed directly, no AI involved.
    const icalEvents: any[] = [];
    for (const r of icalResults) {
      sourceResults.push({ name: `${r.name} (iCal)`, success: r.success });
      icalEvents.push(...r.events);
    }
    sourceResults.push({ name: 'Sunset Board (flyers)', success: boardResult.success });
    icalEvents.push(...boardResult.events);
    sourceResults.push({ name: 'Dear Crisis (feed)', success: dearCrisisResult.success });
    icalEvents.push(...dearCrisisResult.events);
    console.log(`Feeds contributed ${icalEvents.length} events (incl. ${boardResult.events.length} Sunset Board)`);

    const sfplEvents: any[] = [];
    for (const r of sfplResults) {
      sourceResults.push({ name: `${r.name} (SFPL)`, success: r.success });
      sfplEvents.push(...r.events);
      if (r.events.length === 0) console.warn(`SFPL_EMPTY: ${r.name} returned 0 events in range`);
    }
    console.log(`SFPL sources contributed ${sfplEvents.length} events`);

    sourceResults.push({ name: 'Arizmendi Bakery (official calendar)', success: !pizzaError && pizzaResults.length > 0 });

    // Secondary pages run after the primary batch to stay under provider rate limits.
    const secondaryPages = readVenuePages ? await readPages(SECONDARY_EVENT_PAGES, firecrawlApiKey, 2000) : [];
    const pages = [...primaryPages, ...secondaryPages];
    for (const p of pages) sourceResults.push({ name: p.name, success: !!p.content, via: p.via });

    const successfulSources = sourceResults.filter(s => s.success).length;
    const totalSources = sourceResults.length;
    const directCount = pages.filter(p => p.via === 'direct').length;
    console.log(`Read ${successfulSources}/${totalSources} sources (${directCount} pages read directly, ${pages.filter(p => p.via === 'firecrawl').length} via Firecrawl)`);

    // Extract events PER SOURCE in parallel: focused prompts, per-source
    // visibility, no aggregate truncation.
    console.log('--- Extracting with AI (per-source) ---');
    const PER_SOURCE_CAP = 30000;

    const perSourceExtractions = await Promise.all(pages.filter(p => p.content).map(async (p) => {
      let via = p.via;
      let events = await extractEventsWithAI(p.content!.slice(0, PER_SOURCE_CAP), weekStart, weekEnd, p.name, p.url);
      // A direct read that produced nothing may just be a page that fills its
      // listing in the browser. Give the renderer one try before calling it empty.
      if (events.length === 0 && p.via === 'direct' && firecrawlApiKey) {
        const rendered = await scrapeUrl(p.url, firecrawlApiKey, 2000);
        if (rendered) {
          events = await extractEventsWithAI(rendered.slice(0, PER_SOURCE_CAP), weekStart, weekEnd, p.name, p.url);
          via = 'firecrawl';
        }
      }
      // Stamp provenance: attribute each event to the page it was read from.
      const stamped = events.map((e: any) => ({ ...e, source_url: e.source_url || p.url || undefined }));
      return { name: p.name, events: stamped, via };
    }));

    const menus = pizzaResults;

    // Flatten + build per-source breakdown for visibility
    const aiEvents: any[] = [];
    const sourceBreakdown: { name: string; count: number }[] = [];
    for (const r of perSourceExtractions) {
      sourceBreakdown.push({ name: `${r.name} (${r.via === 'direct' ? 'read directly' : 'Firecrawl'})`, count: r.events.length });
      aiEvents.push(...r.events);
      if (r.events.length === 0) console.warn(`EXTRACTION_EMPTY: source "${r.name}" returned 0 events`);
    }
    for (const p of pages.filter(p => !p.content)) {
      sourceBreakdown.push({ name: `${p.name} (could not be read)`, count: 0 });
    }
    for (const r of icalResults) {
      sourceBreakdown.push({ name: `${r.name} (iCal)`, count: r.events.length });
    }
    sourceBreakdown.push({ name: 'Sunset Board (flyers)', count: boardResult.events.length });
    sourceBreakdown.push({ name: 'Dear Crisis (feed)', count: dearCrisisResult.events.length });
    for (const r of sfplResults) {
      sourceBreakdown.push({ name: `${r.name} (SFPL)`, count: r.events.length });
    }

    // Representativeness guard: one venue's recurring class schedule (Outer
    // Village, in practice) used to flood the calendar. Cap what a single
    // venue contributes per week from AI sources, preferring distinct programs.
    const cappedAiEvents = capPerVenue(aiEvents, 6, weekStart);
    if (cappedAiEvents.length < aiEvents.length) {
      console.log(`Venue cap trimmed ${aiEvents.length - cappedAiEvents.length} repeat listing(s)`);
    }

    // Structured sources go first so they win ties: when the same event also
    // came from an AI-read page, the feed's title, time, and link are kept.
    const mergedEvents = [...icalEvents, ...sfplEvents, ...cappedAiEvents];
    const { unique: events, dropped: dedupedInRun } = dedupeEvents(mergedEvents);
    if (dedupedInRun > 0) {
      console.log(`In-run dedupe removed ${dedupedInRun} duplicate event(s) across all sources`);
    }

    const pizzaStatus = pizzaError
      ? `PIZZA_CALENDAR_FAILED — ${pizzaError}`
      : `OK — ${menus.length} menus parsed from official calendar`;

    console.log(`Total to import: ${events.length} events (${icalEvents.length + sfplEvents.length} structured + ${cappedAiEvents.length} AI − ${dedupedInRun} duplicate), ${menus.length} pizza menus`);

    console.log('--- Importing to Database ---');
    const importResults = await importToDatabase(events, menus);

    // A daily run that found nothing new shouldn't email anyone. Write when
    // something changed, something needs review, or something broke.
    const inserted = importResults?.events?.inserted || 0;
    const pending = importResults?.events?.pending || 0;
    const hadErrors = !!importResults?.error || (importResults?.events?.errors?.length || 0) > 0 ||
      (importResults?.menus?.errors?.length || 0) > 0 || !!pizzaError;
    const unreadable = sourceResults.filter(s => !s.success).length;
    const isSundayPT = weekdayPT === 'Sun';
    if (inserted > 0 || pending > 0 || hadErrors || (isSundayPT && unreadable > 0)) {
      await sendNotificationEmail(importResults, weekStart, lastDay, pizzaStatus, sourceBreakdown);
    } else {
      console.log('Nothing new and nothing wrong: no notification email sent');
    }

    const response = {
      success: true,
      dateRange: { from: weekStart, through: lastDay },
      venuePagesRead: readVenuePages,
      sources: {
        total: totalSources,
        successful: successfulSources,
        details: sourceResults,
      },
      extracted: {
        events: events.length,
        menus: menus.length,
      },
      imported: importResults,
    };

    console.log('=== Event Scraper Complete ===');
    console.log(JSON.stringify(response, null, 2));

    return new Response(
      JSON.stringify(response),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('Event scraper error:', error);
    return new Response(
      JSON.stringify({ success: false, error: error instanceof Error ? error.message : 'Unknown error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
