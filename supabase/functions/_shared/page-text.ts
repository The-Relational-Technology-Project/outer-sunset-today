// Read a public web page ourselves, without a scraping service. Good enough
// for server-rendered pages (most venue sites); pages that build their listing
// in the browser come back thin, and the caller falls back to a renderer.

const UA = 'OuterSunsetToday/1.0 (outersunset.today)';

function decode(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&rsquo;|&lsquo;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&ndash;|&mdash;/g, '-').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&[a-z]+;/gi, ' ');
}

/** Visible text of an HTML document, one block per line, plus any JSON-LD (structured event data). */
export function htmlToText(html: string): string {
  const jsonLd = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1].trim()).filter((t) => /"Event"|startDate/.test(t)).join('\n').slice(0, 12000);
  const body = html
    .replace(/<(script|style|noscript|svg|template|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|td|th|br)\s*>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decode(body).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  return jsonLd ? `${text}\n\nSTRUCTURED DATA (JSON-LD):\n${jsonLd}` : text;
}

/** How much a block of text looks like an event listing: counts of dates and clock times. */
export function eventSignals(text: string): number {
  const dates = text.match(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|"startDate"/gi) || [];
  const times = text.match(/\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b/gi) || [];
  return dates.length + times.length;
}

/** Fetch a page and return its text, or null if it can't be read directly. */
export async function fetchPageText(url: string, timeoutMs = 15000): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (type && !/html|text|xml/.test(type)) return null;
    const text = htmlToText(await res.text());
    return text.length >= 200 ? text : null;
  } catch (err) {
    console.warn(`Direct fetch failed for ${url}:`, err instanceof Error ? err.message : err);
    return null;
  }
}
