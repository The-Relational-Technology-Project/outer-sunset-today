import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isLikelyDuplicate, backfillFields, normalizeEventIdentity, verifiedTimeUpdates } from "../_shared/event-identity.ts";
import { isValidDate, normalizeClock, pacificTimestamp } from "../_shared/time.ts";


const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

interface EventInput {
  title: string;
  location: string;
  event_date: string;
  start_time: string;
  end_time?: string;
  description?: string;
  event_type: string;
  source_url?: string;
  verified_calendar_times?: boolean;
  /** 'pending' holds the event for a steward instead of publishing it. */
  status?: string;
}

interface MenuInput {
  restaurant: string;
  location: string;
  menu_date: string;
  special_item: string;
  category: string;
  price?: string;
  hours: string;
}

interface ImportRequest {
  api_key: string;
  events?: EventInput[];
  menus?: MenuInput[];
}

// Normalize location names to ensure consistency
function normalizeLocation(location: string): string {
  const lowerLocation = location.toLowerCase();
  
  // Normalize all Sealevel variations to just "Sealevel"
  if (lowerLocation.includes('sealevel')) {
    return 'Sealevel';
  }
  
  return location;
}

serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { api_key, events = [], menus = [] }: ImportRequest = await req.json();
    
    // Validate API key
    const validApiKey = Deno.env.get('IMPORT_API_KEY');
    if (!validApiKey || api_key !== validApiKey) {
      console.error('Invalid API key provided');
      return new Response(
        JSON.stringify({ error: 'Invalid API key' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log(`Bulk import request: ${events.length} events, ${menus.length} menus`);

    // Initialize Supabase client with service role
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const results = {
      events: {
        inserted: 0,
        pending: 0,
        skipped: 0,
        errors: [] as string[],
        details: [] as { title: string; status: string; id?: string; reason?: string }[]
      },
      menus: {
        inserted: 0,
        updated: 0,
        errors: [] as string[],
        details: [] as { restaurant: string; menu_date: string; status: string; reason?: string }[]
      }
    };

    // Load what's already on the calendar for these dates once, instead of
    // one query per incoming event. Fail closed: if this lookup fails we
    // import nothing rather than risk a calendar full of duplicates.
    type Row = { id: string; title: string; location: string; event_date: string; start_time: string; end_time: string | null; description: string | null; source_url: string | null };
    const byDate = new Map<string, Row[]>();
    const dates = [...new Set(events.map((e) => e?.event_date).filter(isValidDate))].sort();
    if (dates.length > 0) {
      const { data: existingRows, error: lookupError } = await supabase
        .from('events')
        .select('id, title, location, event_date, start_time, end_time, description, source_url')
        .gte('event_date', dates[0])
        .lte('event_date', dates[dates.length - 1])
        .eq('archived', false)
        .limit(5000);
      if (lookupError) throw lookupError;
      for (const row of (existingRows || []) as Row[]) {
        if (!byDate.has(row.event_date)) byDate.set(row.event_date, []);
        byDate.get(row.event_date)!.push(row);
      }
    }

    // Process events
    for (const rawEvent of events) {
      const event = normalizeEventIdentity(rawEvent);
      try {
        // Validate required fields
        if (!event.title || !event.location || !event.event_date || !event.start_time || !event.event_type) {
          results.events.errors.push(`Missing required fields for event: ${event.title || 'unknown'}`);
          results.events.details.push({ title: event.title || 'unknown', status: 'error', reason: 'missing required fields' });
          continue;
        }
        const startClock = normalizeClock(event.start_time);
        const endClock = event.end_time ? normalizeClock(event.end_time) : null;
        if (!isValidDate(event.event_date) || !startClock) {
          results.events.errors.push(`Bad date or time for event: ${event.title} (${event.event_date} ${event.start_time})`);
          results.events.details.push({ title: event.title, status: 'error', reason: 'bad date or time' });
          continue;
        }

        // Normalize location name
        const normalizedLocation = normalizeLocation(event.location);
        const startTime = pacificTimestamp(event.event_date, startClock);
        const endTime = endClock ? pacificTimestamp(event.event_date, endClock) : null;

        // Fuzzy duplicate check: same date + same venue + close start time +
        // strongly overlapping title (see _shared/event-identity.ts).
        const sameDay = byDate.get(event.event_date) || [];
        const candidate = {
          title: event.title,
          location: normalizedLocation,
          event_date: event.event_date,
          start_time: startClock,
          source_url: event.source_url,
          verified_calendar_times: event.verified_calendar_times,
        };
        const existing = sameDay.find((row) => isLikelyDuplicate(row, candidate));

        if (existing) {
          // Keep the existing row, but fill in anything it's missing.
          const patch = { ...backfillFields(existing, {
            ...candidate,
            source_url: event.source_url || null,
            description: event.description || null,
            end_time: endTime,
          }), ...verifiedTimeUpdates(existing, { ...candidate, start_time: startTime, end_time: endTime }) };
          if (Object.keys(patch).length > 0) {
            await supabase.from('events').update(patch).eq('id', existing.id);
            Object.assign(existing, patch);
          }
          results.events.skipped++;
          results.events.details.push({ title: event.title, status: 'skipped', reason: `duplicate of "${existing.title}"` });
          continue;
        }

        // Structured sources publish straight away; anything flagged for
        // review waits in the admin queue.
        const status = event.status === 'pending' ? 'pending' : 'approved';
        const row = {
          title: event.title,
          location: normalizedLocation,
          event_date: event.event_date,
          start_time: startTime,
          end_time: endTime,
          description: event.description || null,
          event_type: event.event_type,
          source_url: event.source_url || null,
          status,
          archived: false,
        };
        const { data: inserted, error: insertError } = await supabase
          .from('events')
          .insert(row)
          .select('id')
          .single();

        if (insertError) {
          results.events.errors.push(`Failed to insert ${event.title}: ${insertError.message}`);
          results.events.details.push({ title: event.title, status: 'error', reason: insertError.message });
          console.error(`Error inserting event ${event.title}:`, insertError);
        } else {
          if (status === 'pending') results.events.pending++; else results.events.inserted++;
          results.events.details.push({ title: event.title, status: status === 'pending' ? 'pending' : 'inserted', id: inserted.id });
          // Later events in this same batch must see this one.
          if (!byDate.has(row.event_date)) byDate.set(row.event_date, []);
          byDate.get(row.event_date)!.push({ id: inserted.id, ...row });
          console.log(`${status === 'pending' ? 'Held for review' : 'Inserted'}: ${event.title} (${inserted.id})`);
        }
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Unknown error';
        results.events.errors.push(`Error processing ${event.title}: ${errorMessage}`);
        results.events.details.push({ title: event.title || 'unknown', status: 'error', reason: errorMessage });
      }
    }

    // Process menus
    for (const menu of menus) {
      try {
        // Validate required fields
        if (!menu.restaurant || !menu.location || !menu.menu_date || !menu.special_item || !menu.category || !menu.hours) {
          results.menus.errors.push(`Missing required fields for menu: ${menu.restaurant || 'unknown'}`);
          results.menus.details.push({ restaurant: menu.restaurant || 'unknown', menu_date: menu.menu_date || 'unknown', status: 'error', reason: 'missing required fields' });
          continue;
        }

        // Check if menu already exists for this restaurant + date
        const { data: existing } = await supabase
          .from('daily_menus')
          .select('id')
          .eq('restaurant', menu.restaurant)
          .eq('menu_date', menu.menu_date)
          .maybeSingle();

        if (existing) {
          // Update existing menu
          const { error: updateError } = await supabase
            .from('daily_menus')
            .update({
              location: menu.location,
              special_item: menu.special_item,
              category: menu.category,
              price: menu.price || null,
              hours: menu.hours
            })
            .eq('id', existing.id);

          if (updateError) {
            results.menus.errors.push(`Failed to update ${menu.restaurant} for ${menu.menu_date}: ${updateError.message}`);
            results.menus.details.push({ restaurant: menu.restaurant, menu_date: menu.menu_date, status: 'error', reason: updateError.message });
          } else {
            results.menus.updated++;
            results.menus.details.push({ restaurant: menu.restaurant, menu_date: menu.menu_date, status: 'updated' });
            console.log(`Updated menu: ${menu.restaurant} for ${menu.menu_date}`);
          }
        } else {
          // Insert new menu
          const { error: insertError } = await supabase
            .from('daily_menus')
            .insert({
              restaurant: menu.restaurant,
              location: menu.location,
              menu_date: menu.menu_date,
              special_item: menu.special_item,
              category: menu.category,
              price: menu.price || null,
              hours: menu.hours
            });

          if (insertError) {
            results.menus.errors.push(`Failed to insert ${menu.restaurant} for ${menu.menu_date}: ${insertError.message}`);
            results.menus.details.push({ restaurant: menu.restaurant, menu_date: menu.menu_date, status: 'error', reason: insertError.message });
          } else {
            results.menus.inserted++;
            results.menus.details.push({ restaurant: menu.restaurant, menu_date: menu.menu_date, status: 'inserted' });
            console.log(`Inserted menu: ${menu.restaurant} for ${menu.menu_date}`);
          }
        }
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Unknown error';
        results.menus.errors.push(`Error processing ${menu.restaurant}: ${errorMessage}`);
        results.menus.details.push({ restaurant: menu.restaurant || 'unknown', menu_date: menu.menu_date || 'unknown', status: 'error', reason: errorMessage });
      }
    }

    const success = results.events.errors.length === 0 && results.menus.errors.length === 0;
    
    console.log(`Bulk import complete. Events: ${results.events.inserted} inserted, ${results.events.pending} held, ${results.events.skipped} skipped. Menus: ${results.menus.inserted} inserted, ${results.menus.updated} updated.`);

    return new Response(
      JSON.stringify({ success, ...results }),
      { 
        status: 200, 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
      }
    );

  } catch (err) {
    console.error('Bulk import error:', err);
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : 'Unknown error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
