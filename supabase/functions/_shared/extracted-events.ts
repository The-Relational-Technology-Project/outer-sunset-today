// Checks applied to anything an AI model read off a page, a flyer, or a
// pasted message before it can reach the calendar. A model can misread a date
// or invent a time; it cannot get an out-of-range date or a malformed time
// past this, and anything that merely looks odd is held for a person.

import { isValidDate, normalizeClock } from './time.ts';

export const EVENT_TYPES = ['community', 'food', 'music', 'wellness', 'outdoor', 'art', 'family', 'market', 'volunteer'] as const;

const TYPE_ALIASES: Record<string, string> = {
  arts: 'art', sports: 'outdoor', sport: 'outdoor', education: 'community', other: 'community',
  kids: 'family', class: 'community', fitness: 'wellness', nature: 'outdoor',
};

export function normalizeEventType(raw: unknown): string {
  const t = String(raw || '').toLowerCase().trim();
  if ((EVENT_TYPES as readonly string[]).includes(t)) return t;
  return TYPE_ALIASES[t] || 'community';
}

export interface CheckedEvent {
  title: string;
  location: string;
  event_date: string;
  start_time: string;
  end_time?: string;
  description?: string;
  event_type: string;
  source_url?: string;
  /** 'pending' when a person should look before it goes public. */
  status?: 'pending';
  review_reason?: string;
}

export interface CheckResult { events: CheckedEvent[]; rejected: { title: string; reason: string }[] }

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/**
 * Validate AI-extracted events. `from` is inclusive, `to` exclusive (both
 * YYYY-MM-DD); pass null for either to skip that bound.
 */
export function checkExtractedEvents(raw: unknown, from: string | null, to: string | null): CheckResult {
  const events: CheckedEvent[] = [];
  const rejected: { title: string; reason: string }[] = [];
  if (!Array.isArray(raw)) return { events, rejected };

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const title = String(e.title || '').replace(/\s+/g, ' ').replace(/[™®]/g, '').trim();
    const location = String(e.location || '').replace(/\s+/g, ' ').trim();
    const start = normalizeClock(e.start_time);
    const end = normalizeClock(e.end_time);

    if (title.length < 3) { rejected.push({ title: title || '(untitled)', reason: 'no usable title' }); continue; }
    if (!isValidDate(e.event_date)) { rejected.push({ title, reason: `bad date "${String(e.event_date)}"` }); continue; }
    if (from && e.event_date < from) { rejected.push({ title, reason: `before ${from}` }); continue; }
    if (to && e.event_date >= to) { rejected.push({ title, reason: `after the import window` }); continue; }
    if (!start) { rejected.push({ title, reason: 'no start time on the source' }); continue; }
    if (!location) { rejected.push({ title, reason: 'no location' }); continue; }

    const out: CheckedEvent = {
      title: title.slice(0, 200),
      location: location.slice(0, 200),
      event_date: e.event_date,
      start_time: start,
      description: typeof e.description === 'string' && e.description.trim() ? e.description.trim().slice(0, 600) : undefined,
      event_type: normalizeEventType(e.event_type),
      source_url: typeof e.source_url === 'string' && /^https?:\/\//.test(e.source_url) ? e.source_url : undefined,
    };
    // An end before the start is a misread, not an overnight event: drop the end, keep the event.
    if (end && minutes(end) > minutes(start)) out.end_time = end;

    const s = minutes(start);
    const reasons: string[] = [];
    if (s < 6 * 60) reasons.push(`starts at ${start}, unusually early`);
    if (s >= 23 * 60 + 30) reasons.push(`starts at ${start}, unusually late`);
    if (out.end_time && minutes(out.end_time) - s > 12 * 60) reasons.push('runs longer than 12 hours');
    if (reasons.length) { out.status = 'pending'; out.review_reason = reasons.join('; '); }

    events.push(out);
  }
  return { events, rejected };
}

/** Parse a model reply that should be a JSON array (tolerates code fences and stray prose). */
export function parseJsonArray(reply: string): unknown[] {
  let s = (reply || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const first = s.indexOf('[');
  const last = s.lastIndexOf(']');
  if (first !== -1 && last > first) s = s.slice(first, last + 1);
  try {
    const parsed = JSON.parse(s);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
