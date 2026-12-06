// quick-add-event: the steward's one door for events found in the wild.
// Paste a WhatsApp message, attach a flyer photo, or give a link; this reads
// it and returns the events it found for review. Nothing is saved here: the
// admin page shows the result for editing and publishes through add-events,
// so everything lands through the same duplicate check as every other source.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isAuthorizedWrite, unauthorized } from "../_shared/auth.ts";
import { addDays, pacificToday } from "../_shared/time.ts";
import { fetchPageText } from "../_shared/page-text.ts";
import { checkExtractedEvents, EVENT_TYPES, parseJsonArray } from "../_shared/extracted-events.ts";
import { isLikelyDuplicate } from "../_shared/event-identity.ts";
import { AiUnavailable, chat } from "../_shared/ai.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-api-key',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const MAX_TEXT = 20000;
const MAX_IMAGE_CHARS = 8_000_000; // ~6 MB image as a data URL

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const body = await req.json();
    if (!isAuthorizedWrite(req, body)) return unauthorized(corsHeaders);

    const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_TEXT) : '';
    const image = typeof body.image === 'string' && /^data:image\/(png|jpe?g|webp|gif|heic|heif);base64,/.test(body.image) ? body.image : '';
    const link = typeof body.url === 'string' && /^https?:\/\/\S+$/.test(body.url.trim()) ? body.url.trim() : '';
    if (!text && !image && !link) return json({ error: 'Send text, an image, or a link.' }, 400);
    if (image.length > MAX_IMAGE_CHARS) return json({ error: 'That image is too large. Try a smaller photo or a screenshot.' }, 413);

    let pageText = '';
    if (link) {
      pageText = (await fetchPageText(link))?.slice(0, MAX_TEXT) || '';
      if (!pageText && !text && !image) {
        return json({ error: "Couldn't read that page. Paste the event's text or a screenshot instead." }, 422);
      }
    }

    const today = pacificToday();
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'long' }).format(new Date());
    const instructions = `You are helping a neighborhood steward in San Francisco's Outer Sunset add events to a community calendar. Read the material below (a pasted message, a flyer photo, and/or a web page) and list every event it announces.

TODAY: ${weekday}, ${today} (Pacific Time).

For each event return:
- title: the event's name, short and clean (no dates, no emoji)
- location: the venue name and street address as given. If none is given, use "" (empty).
- event_date: YYYY-MM-DD. Resolve "tonight", "tomorrow", "this Saturday", "Dec 12" against TODAY; a date with no year means its next occurrence on or after TODAY.
- start_time: HH:MM, 24-hour, exactly as stated. If no start time is stated, use null. Never guess.
- end_time: HH:MM if stated, otherwise null.
- description: 1-2 plain sentences from the material: what it is, who it's for, cost if stated. No hype.
- event_type: one of ${EVENT_TYPES.join(', ')}

Rules:
- Only use what the material says. Do not add details from memory.
- A recurring event ("every Tuesday") becomes one entry per occurrence for the next 3 weeks.
- A multi-day event becomes one entry per day.
- Ignore chat chatter, replies, and anything that isn't an event announcement.

Return ONLY a JSON array, no markdown. If there are no events, return [].`;

    const material = [
      text ? `PASTED TEXT:\n${text}` : '',
      pageText ? `WEB PAGE (${link}):\n${pageText}` : '',
      image ? 'A flyer or screenshot is attached.' : '',
    ].filter(Boolean).join('\n\n');

    const userContent: unknown[] = [{ type: 'text', text: `${instructions}\n\n${material}` }];
    if (image) userContent.push({ type: 'image_url', image_url: { url: image } });

    let reply = '';
    try {
      ({ text: reply } = await chat([
        { role: 'system', content: 'You extract event listings. Respond with a JSON array only.' },
        { role: 'user', content: userContent },
      ], { temperature: 0.1, max_tokens: 8000 }));
    } catch (err) {
      if (err instanceof AiUnavailable && err.status === 429) return json({ error: 'The reader is busy. Try again in a minute.' }, 429);
      throw err;
    }
    const parsed = parseJsonArray(reply || '[]');

    // Events the model found but couldn't fully pin down (no time, no place)
    // still come back, flagged, so the steward can fill the gap by hand.
    const incomplete: Record<string, unknown>[] = [];
    const complete: unknown[] = [];
    for (const item of parsed) {
      const e = (item || {}) as Record<string, unknown>;
      if (!e.title) continue;
      if (!e.start_time || !e.location || !e.event_date) incomplete.push(e);
      else complete.push(e);
    }
    const { events, rejected } = checkExtractedEvents(complete, today, addDays(today, 370));

    // Tell the steward which of these are already on the calendar.
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const dates = [...new Set(events.map((e) => e.event_date))];
    let existing: { id: string; title: string; location: string; event_date: string; start_time: string; status: string }[] = [];
    if (dates.length) {
      const { data, error } = await supabase
        .from('events')
        .select('id, title, location, event_date, start_time, status')
        .in('event_date', dates)
        .eq('archived', false);
      if (error) throw error;
      existing = data || [];
    }

    const results = [
      ...events.map((e) => {
        const match = existing.find((row) => isLikelyDuplicate(row, e));
        return {
          title: e.title,
          location: e.location,
          event_date: e.event_date,
          start_time: e.start_time,
          end_time: e.end_time || '',
          description: e.description || '',
          event_type: e.event_type,
          source_url: link || '',
          already_listed: match ? { id: match.id, title: match.title, status: match.status } : null,
          needs: e.review_reason ? [e.review_reason] : [],
        };
      }),
      ...incomplete.map((e) => ({
        title: String(e.title).trim(),
        location: typeof e.location === 'string' ? e.location : '',
        event_date: typeof e.event_date === 'string' ? e.event_date : '',
        start_time: '',
        end_time: '',
        description: typeof e.description === 'string' ? e.description : '',
        event_type: 'community',
        source_url: link || '',
        already_listed: null,
        needs: [
          !e.event_date ? 'no date found' : '',
          !e.start_time ? 'no start time found' : '',
          !e.location ? 'no location found' : '',
        ].filter(Boolean),
      })),
    ];

    console.log(`quick-add-event: ${results.length} event(s) read, ${rejected.length} rejected`, JSON.stringify(rejected));
    return json({ success: true, events: results, rejected });
  } catch (error) {
    console.error('Error in quick-add-event:', error);
    return json({ error: error instanceof Error ? error.message : 'Could not read that' }, 500);
  }
});
