export const ARIZMENDI_URL = 'https://www.arizmendibakery.com/pizza';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function text(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/\s+/g, ' ').trim();
}

// Trust the calendar's header, never infer a month from today's date or the request.
export function parseArizmendiCalendar(html: string, expectedMonth: string) {
  const heading = html.match(/<h3[^>]*>\s*([A-Za-z]+)\s+(\d{4})\s*<\/h3>/i);
  const month = heading ? MONTHS.findIndex(m => m.toLowerCase() === heading[1].toLowerCase()) + 1 : 0;
  const actualMonth = heading && month ? `${heading[2]}-${String(month).padStart(2, '0')}` : '';
  if (actualMonth !== expectedMonth) throw new Error(`Arizmendi calendar month mismatch: expected ${expectedMonth}, got ${actualMonth || 'no header'}`);

  const menus = [];
  for (const cell of html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)) {
    const day = cell[1].match(/<p\b[^>]*class=["']yasp-num["'][^>]*>\s*(\d+)\s*<\/p>/i);
    const item = cell[1].match(/<p\b[^>]*class=["']yasp-item["'][^>]*>([\s\S]*?)<\/p>/i);
    if (!day || !item) continue;
    const menu_date = `${actualMonth}-${day[1].padStart(2, '0')}`;
    const date = new Date(`${menu_date}T12:00:00Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== menu_date) continue;
    const special_item = text(item[1]);
    if (!special_item || /\bclosed\b/i.test(special_item) || date.getUTCDay() === 1) continue;
    menus.push({ restaurant: 'Arizmendi Bakery', location: '1331 9th Ave, San Francisco', menu_date, special_item, category: 'pizza', hours: '11am until sold out' });
  }
  if (!menus.length) throw new Error(`Arizmendi ${expectedMonth}: no pizza entries found`);
  return menus;
}

export async function fetchArizmendiMenus(start: string, end: string) {
  const months = [...new Set([start.slice(0, 7), end.slice(0, 7)])];
  // A window that reaches into next month often asks for a calendar the bakery
  // hasn't posted yet. That must not cost us the month that is posted.
  const pages = await Promise.allSettled(months.map(async month => {
    const [year, mon] = month.split('-');
    // The bakery uses POST mon/year fields; ?month=YYYY-MM is silently ignored.
    const response = await fetch(ARIZMENDI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ mon: String(Number(mon)), year }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`Arizmendi [${response.status}]`);
    return parseArizmendiCalendar(await response.text(), month);
  }));
  const ok = pages.flatMap(p => p.status === 'fulfilled' ? p.value : []);
  const failures = pages.flatMap(p => p.status === 'rejected' ? [p.reason instanceof Error ? p.reason.message : String(p.reason)] : []);
  for (const f of failures) console.warn(`Arizmendi month skipped: ${f}`);
  // Only the first month (the one containing today) is required.
  if (pages[0].status === 'rejected') throw new Error(failures[0]);
  return ok.filter(menu => menu.menu_date >= start && menu.menu_date <= end);
}
