// San Francisco Public Library branch listings (sfpl.org/events). Each program
// is an <article about="/events/..."> carrying a machine-readable
// <time datetime="START/END"> with the Pacific offset, so dates and times are
// read exactly, with no AI and no guessing whether "1:30" is morning or afternoon.

export interface SfplSource { name: string; url: string; location: string }

export interface SfplEvent {
  title: string;
  location: string;
  event_date: string;
  start_time: string;
  end_time?: string;
  description: string;
  event_type: string;
  source_url: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function eventType(title: string, topics: string): string {
  const t = `${title} ${topics}`.toLowerCase();
  if (/storytime|babies|toddler|families|chess|trinket|puppy|teen|lego|kids|stuffie/.test(t)) return 'family';
  if (/meditation|fitness|wellness|health|yoga/.test(t)) return 'wellness';
  if (/music|performance|jazz|dance|concert/.test(t)) return 'music';
  if (/knitting|craft|art|creative|book club|reading|writ|journal/.test(t)) return 'art';
  return 'community';
}

/** Parse one listing page. Returns every program on it plus those inside [from, to). */
export function parseSfplListing(html: string, source: SfplSource, from: string, to: string): { all: number; lastDate: string | null; events: SfplEvent[] } {
  // Blocks nest an image <article>, so split on each program's opening tag
  // rather than matching to the first closing tag.
  const blocks = html.split(/(?=<article\b[^>]*\babout="\/events\/)/).slice(1);
  const events: SfplEvent[] = [];
  let lastDate: string | null = null;

  for (const block of blocks) {
    const time = block.match(/<time[^>]*datetime="(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})[^"\/]*(?:\/(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})[^"]*)?"/);
    const title = block.match(/class="event__title"[\s\S]*?<a[^>]*>\s*(?:<span>)?([\s\S]*?)(?:<\/span>)?\s*<\/a>/);
    const href = block.match(/^<article\b[^>]*\babout="([^"]+)"/);
    if (!time || !title) continue;

    const [, event_date, start, endDate, end] = time;
    lastDate = event_date;
    if (event_date < from || event_date >= to) continue;

    const name = decodeEntities(title[1].replace(/<[^>]+>/g, ' '));
    if (!name) continue;
    const topics = decodeEntities(
      (block.match(/field--name-field-event-topic[\s\S]*?<\/div>\s*<\/div>/) || [''])[0].replace(/<[^>]+>/g, ' '),
    );
    events.push({
      title: name,
      location: source.location,
      event_date,
      start_time: start,
      end_time: end && endDate === event_date && end > start ? end : undefined,
      description: `Free program at the ${source.name.replace(' Library', '')} branch of the San Francisco Public Library.`,
      event_type: eventType(name, topics),
      source_url: href ? `https://sfpl.org${href[1]}` : source.url,
    });
  }
  return { all: blocks.length, lastDate, events };
}

/** Fetch a branch's programs for [from, to), following pages until the listing passes the window. */
export async function fetchSfplBranch(source: SfplSource, from: string, to: string): Promise<{ name: string; events: SfplEvent[]; success: boolean }> {
  try {
    const events: SfplEvent[] = [];
    let sawAny = false;
    for (let page = 0; page < 6; page++) {
      const res = await fetch(`${source.url}&page=${page}`, {
        headers: { 'User-Agent': 'OuterSunsetToday/1.0 (outersunset.today)' },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        console.error(`SFPL fetch failed ${source.name} page ${page}: ${res.status}`);
        break;
      }
      const parsed = parseSfplListing(await res.text(), source, from, to);
      if (parsed.all === 0) break;
      sawAny = true;
      events.push(...parsed.events);
      if (!parsed.lastDate || parsed.lastDate >= to) break;
    }
    // The same program can straddle two pages.
    const seen = new Set<string>();
    const unique = events.filter((e) => {
      const k = `${e.source_url}|${e.event_date}|${e.start_time}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    console.log(`SFPL ${source.name}: ${unique.length} events in range`);
    return { name: source.name, events: unique, success: sawAny };
  } catch (err) {
    console.error(`SFPL error ${source.name}:`, err);
    return { name: source.name, events: [], success: false };
  }
}
