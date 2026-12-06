import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { isValidDate, normalizeClock, pacificTimestamp, pacificToday } from "../_shared/time.ts";
import { EVENT_TYPES, normalizeEventType } from "../_shared/extracted-events.ts";
import { AiUnavailable, chat } from "../_shared/ai.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { submission_id } = await req.json();

    if (!submission_id) {
      return new Response(
        JSON.stringify({ error: 'Submission ID is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log('Processing flyer submission:', submission_id);

    // Get submission details
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    );

    const { data: submission, error: fetchError } = await supabaseAdmin
      .from('flyer_submissions')
      .select('*')
      .eq('id', submission_id)
      .single();

    if (fetchError || !submission) {
      return new Response(
        JSON.stringify({ error: 'Submission not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (submission.processed) {
      return new Response(
        JSON.stringify({ error: 'Submission already processed' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Download the image from storage
    const { data: imageData, error: downloadError } = await supabaseAdmin.storage
      .from('event-flyers')
      .download(submission.storage_path);

    if (downloadError || !imageData) {
      throw new Error('Failed to download image from storage');
    }

    // Convert blob to base64 (chunked to avoid stack overflow)
    const arrayBuffer = await imageData.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);
    let base64 = '';
    const chunkSize = 0x8000; // 32KB chunks
    for (let i = 0; i < uint8Array.length; i += chunkSize) {
      const chunk = uint8Array.subarray(i, Math.min(i + chunkSize, uint8Array.length));
      base64 += String.fromCharCode(...chunk);
    }
    base64 = btoa(base64);
    const mimeType = imageData.type || 'image/jpeg';
    const imageBase64 = `data:${mimeType};base64,${base64}`;

    console.log('Scanning event flyer with AI...');

    // Call Lovable AI with vision to extract event details
    let aiData: any;
    try {
      ({ raw: aiData } = await chat(
        [
          {
            role: 'system',
            content: 'You are an expert at extracting event information from flyers and posters. Extract all relevant details accurately.'
          },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Extract the event details from this flyer. Today is ${pacificToday()} (Pacific Time); a flyer that prints no year means the next occurrence of that date. Provide the title, location (street address or venue name), date (in YYYY-MM-DD format), start time (in HH:MM format, 24-hour, exactly as printed), end time if shown (in HH:MM format), a description of what the event is about, and event type (choose from: ${EVENT_TYPES.join(', ')}). Copy what the flyer says; do not guess details it does not show.`
              },
              {
                type: 'image_url',
                image_url: {
                  url: imageBase64
                }
              }
            ]
          }
        ],
        { extra: {
        tools: [
          {
            type: 'function',
            function: {
              name: 'extract_event_details',
              description: 'Extract structured event information from a flyer',
              parameters: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Event title or name' },
                  location: { type: 'string', description: 'Venue name or street address' },
                  event_date: { type: 'string', description: 'Event date in YYYY-MM-DD format' },
                  start_time: { type: 'string', description: 'Start time in HH:MM format (24-hour)' },
                  end_time: { type: 'string', description: 'End time in HH:MM format (24-hour), if available' },
                  description: { type: 'string', description: 'Brief description of the event' },
                  event_type: { 
                    type: 'string', 
                    enum: [...EVENT_TYPES],
                    description: 'Category that best fits the event'
                  }
                },
                required: ['title', 'location', 'event_date', 'start_time', 'description', 'event_type'],
                additionalProperties: false
              }
            }
          }
        ],
        tool_choice: { type: 'function', function: { name: 'extract_event_details' } }
        } },
      ));
    } catch (err) {
      if (err instanceof AiUnavailable && err.status === 429) {
        return new Response(
          JSON.stringify({ error: 'Rate limit exceeded. Please try again later.' }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      throw err;
    }
    console.log('AI response:', JSON.stringify(aiData));

    // Extract the function call result
    const toolCall = aiData.choices?.[0]?.message?.tool_calls?.[0];
    if (!toolCall || !toolCall.function?.arguments) {
      throw new Error('Failed to extract event details from image');
    }

    const eventDetails = JSON.parse(toolCall.function.arguments);
    console.log('Extracted event details:', eventDetails);

    // The flyer's times are Pacific wall-clock times. This function runs in
    // UTC, so they must be stamped with the Pacific offset, not parsed bare
    // (which used to publish a 7pm event at 11am).
    const startClock = normalizeClock(eventDetails.start_time);
    const endClock = eventDetails.end_time ? normalizeClock(eventDetails.end_time) : null;
    if (!isValidDate(eventDetails.event_date) || !startClock) {
      throw new Error(`Could not read a date and start time from this flyer (got "${eventDetails.event_date}" "${eventDetails.start_time}"). Add the event by hand instead.`);
    }
    eventDetails.start_time = startClock;
    eventDetails.end_time = endClock || '';
    eventDetails.event_type = normalizeEventType(eventDetails.event_type);
    const startTimestamp = pacificTimestamp(eventDetails.event_date, startClock);
    const endTimestamp = endClock ? pacificTimestamp(eventDetails.event_date, endClock) : null;

    const { data: event, error: eventError } = await supabaseAdmin
      .from('events')
      .insert({
        title: eventDetails.title,
        location: eventDetails.location,
        event_date: eventDetails.event_date,
        start_time: startTimestamp,
        end_time: endTimestamp,
        description: eventDetails.description,
        event_type: eventDetails.event_type,
        status: 'pending'
      })
      .select()
      .single();

    if (eventError) {
      console.error('Database error:', eventError);
      throw eventError;
    }

    // Update the submission as processed
    await supabaseAdmin
      .from('flyer_submissions')
      .update({
        processed: true,
        event_id: event.id,
        processing_notes: `Successfully extracted: ${eventDetails.title}`
      })
      .eq('id', submission_id);

    console.log('Event created:', event);

    // Convert the timestamps back to date and time strings for editing
    const eventForEditing = {
      ...eventDetails,
      id: event.id, // Include the database ID so it can be updated
      start_time: eventDetails.start_time,
      end_time: eventDetails.end_time || ''
    };

    return new Response(
      JSON.stringify({ 
        success: true, 
        event: eventForEditing,
        message: 'Event extracted and submitted for approval!'
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('Error in scan-event-flyer:', error);
    return new Response(
      JSON.stringify({ 
        error: error instanceof Error ? error.message : 'Failed to scan flyer' 
      }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
