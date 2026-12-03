import { describe, expect, test } from 'bun:test';
import { fetchArizmendiMenus, parseArizmendiCalendar } from './arizmendi.ts';

const calendar = (month: string, cells: string) => `<h3>${month}</h3><table>${cells}</table>`;
const cell = (day: number, item: string) => `<td><p class="yasp-num">${day}</p><p class="yasp-item">${item}</p></td>`;

describe('Arizmendi official calendar', () => {
  test('December 3 pizza is preserved verbatim with the correct date', () => {
    const rows = parseArizmendiCalendar(calendar('December 2026', cell(3, 'roasted, yellow potateos, spinach, white cheddar, garlic oil, parmesan')), '2026-12');
    expect(rows[0].menu_date).toBe('2026-12-03');
    expect(rows[0].special_item).toBe('roasted, yellow potateos, spinach, white cheddar, garlic oil, parmesan');
  });
  test('never relabels an ignored month request', () => {
    expect(() => parseArizmendiCalendar(calendar('November 2026', cell(29, 'mushrooms')), '2026-12')).toThrow('month mismatch');
  });
  test('Monday and explicitly closed holiday days are not pizzas', () => {
    const rows = parseArizmendiCalendar(calendar('December 2026', cell(3, 'potatoes') + cell(7, 'unexpected pizza') + cell(25, 'bakery closed for<br />holiday')), '2026-12');
    expect(rows.map(r => r.menu_date)).toEqual(['2026-12-03']);
  });
  test('month-crossing weeks request both actual months via POST', async () => {
    const original = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      expect(init.method).toBe('POST');
      const body = new URLSearchParams(String(init.body));
      requests.push(body.toString());
      return new Response(body.get('mon') === '11'
        ? calendar('November 2026', cell(29, 'mushrooms'))
        : calendar('December 2026', cell(3, 'potatoes') + cell(8, 'outside week')));
    }) as typeof fetch;
    try {
      const menus = await fetchArizmendiMenus('2026-11-29', '2026-12-06');
      expect(requests).toEqual(['mon=11&year=2026', 'mon=12&year=2026']);
      expect(menus.map(m => m.menu_date)).toEqual(['2026-11-29', '2026-12-03']);
    } finally { globalThis.fetch = original; }
  });
});