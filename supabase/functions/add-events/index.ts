import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isLikelyDuplicate, backfillFields, normalizeEventIdentity } from "../_shared/event-identity.ts";
import { isAuthorizedWrite, unauthorized } from "../_shared/auth.ts";
import { isValidDate, normalizeClock, pacificTimestamp } from "../_shared/time.ts";
import { normalizeEventType } from "../_shared/extracted-events.ts";

// Publishes events straight to the calendar, so it is never open: callers send
// the import key (x-api-key header or api_key) or the admin password.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-api-key',
};

interface EventInput {
  title: string;
  location: string;
  event_date: string;
  start_time: string;
  end_time?: string;
  description?: string;
  event_type: string;
  status?: string;
  source_url?: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const body = await req.json();
    if (!isAuthorizedWrite(req, body)) return unauthorized(corsHeaders);

    const { events } = body;
    if (!events || !Array.isArray(events)) return json({ error: 'events array required' }, 400);
    if (events.length > 200) return json({ error: 'at most 200 events per request' }, 400);

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const results = {
      inserted: 0,
      skipped: 0,
      errors: [] as string[],
      details: [] as { title: string; status: string; id?: string; reason?: string }[],
    };

    for (const rawEvent of events as EventInput[]) {
      const title = String(rawEvent?.title || '').trim();
      try {
        const startClock = normalizeClock(rawEvent?.start_time);
        const endClock = rawEvent?.end_time ? normalizeClock(rawEvent.end_time) : null;
        if (!title || !rawEvent?.location || !isValidDate(rawEvent?.event_date) || !startClock) {
          throw new Error('needs a title, location, event_date (YYYY-MM-DD) and start_time (HH:MM, Pacific)');
        }
        const event = normalizeEventIdentity({ ...rawEvent, title, start_time: startClock });

        // Fuzzy duplicate check (same date + same venue + close time + similar title)
        const { data: sameDay, error: lookupError } = await supabase
          .from('events')
          .select('id, title, location, event_date, start_time, end_time, description, source_url, status')
          .eq('event_date', event.event_date)
          .eq('archived', false);
        if (lookupError) throw lookupError;

        const startTime = pacificTimestamp(event.event_date, startClock);
        const endTime = endClock ? pacificTimestamp(event.event_date, endClock) : null;
        const candidate = {
          title: event.title,
          location: event.location,
          event_date: event.event_date,
          start_time: startClock,
          source_url: event.source_url,
        };
        const existing = (sameDay || []).find((row) => isLikelyDuplicate(row, candidate));

        if (existing) {
          const patch = backfillFields(existing, {
            ...candidate,
            source_url: event.source_url || null,
            description: event.description || null,
            end_time: endTime,
          });
          if (Object.keys(patch).length > 0) {
            await supabase.from('events').update(patch).eq('id', existing.id);
          }
          results.skipped++;
          results.details.push({ title: event.title, status: 'skipped', id: existing.id, reason: `already listed as "${existing.title}"${existing.status !== 'approved' ? ` (${existing.status})` : ''}` });
          continue;
        }

        const { data: inserted, error } = await supabase
          .from('events')
          .insert({
            title: event.title,
            location: event.location,
            event_date: event.event_date,
            start_time: startTime,
            end_time: endTime,
            description: event.description || null,
            event_type: normalizeEventType(event.event_type),
            source_url: event.source_url || null,
            status: event.status === 'pending' ? 'pending' : 'approved',
            archived: false,
          })
          .select('id')
          .single();

        if (error) throw error;
        results.inserted++;
        results.details.push({ title: event.title, status: 'inserted', id: inserted.id });
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Unknown error';
        results.errors.push(`${title || 'unknown'}: ${reason}`);
        results.details.push({ title: title || 'unknown', status: 'error', reason });
      }
    }

    console.log('Event import results:', results.inserted, 'inserted,', results.skipped, 'skipped,', results.errors.length, 'errors');
    return json({ success: results.errors.length === 0, ...results });
  } catch (error) {
    console.error('Error:', error);
    return json({ error: error instanceof Error ? error.message : 'Unknown error' }, 500);
  }
});
