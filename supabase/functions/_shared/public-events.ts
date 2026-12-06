// Attribution for the public events feed: name the place a listing first came from.

const KNOWN_PUBLISHERS: Record<string, string> = {
  'sunsetboard.org': 'Sunset Board',
  'sunset.dearcrisis.com': 'Dear Crisis Sunset Calendar',
  'sfpl.org': 'San Francisco Public Library',
  'sunsetdunes.org': 'Sunset Dunes Park',
  'faroutwestcommunity.org': 'Far Out West Community Garden',
  'richmondsunsetnews.com': 'Richmond Review / Sunset Beacon',
  'sunsetmercantilesf.com': 'Sunset Mercantile',
  'sunsetsocialclub.org': 'Sunset Social Club',
  'outervillagesf.com': 'Outer Village',
  'sealevelsf.com': 'Sealevel',
  'blackbirdsf.com': 'Black Bird Bookstore',
  'inner-sunset.org': 'Inner Sunset Park Neighbors',
  'sunsetneighbors.org': 'Outer Sunset Neighbors',
  'greenapplebooks.com': 'Green Apple Books',
  'mobilize.us': 'Mobilize',
  'eventbrite.com': 'Eventbrite',
  'luma.com': 'Luma',
  'lu.ma': 'Luma',
  'meetup.com': 'Meetup',
};

export function originalSource(sourceUrl: string | null | undefined): { name: string; domain: string; url: string } | null {
  if (!sourceUrl) return null;
  try {
    const url = new URL(sourceUrl);
    if (!/^https?:$/.test(url.protocol)) return null;
    const domain = url.hostname.replace(/^www\./, '').toLowerCase();
    if (domain === 'outersunset.today') return null;
    return { name: KNOWN_PUBLISHERS[domain] || domain, domain, url: sourceUrl };
  } catch {
    return null;
  }
}
