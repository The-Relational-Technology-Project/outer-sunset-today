import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { FIRECRAWL_V2, readFirecrawlResponse, searchResults } from "../_shared/firecrawl.ts";
import { isAuthorizedWrite, unauthorized } from "../_shared/auth.ts";

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // Spends the neighborhood's scraping credits, so it is never open.
    const body = await req.json();
    if (!isAuthorizedWrite(req, body)) return unauthorized(corsHeaders);
    const { query, options } = body;

    if (!query) {
      return new Response(
        JSON.stringify({ success: false, error: 'Query is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const apiKey = Deno.env.get('FIRECRAWL_API_KEY');
    if (!apiKey) {
      console.error('FIRECRAWL_API_KEY not configured');
      return new Response(
        JSON.stringify({ success: false, error: 'Firecrawl connector not configured' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log('Searching:', query);

    const response = await fetch(`${FIRECRAWL_V2}/search`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        limit: options?.limit || 5,
        lang: options?.lang || 'en',
        country: options?.country || 'us',
        tbs: options?.tbs,
        scrapeOptions: options?.scrapeOptions || { formats: ['markdown'] },
      }),
    });

    if (!response.ok) {
      const details = await response.text();
      console.error(`Firecrawl [${response.status}]: ${details}`);
      return new Response(JSON.stringify({ success: false, error: 'Firecrawl request failed', status: response.status, details }), {
        status: response.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const data = await readFirecrawlResponse(response);

    console.log('Search successful for:', query);
    return new Response(
      JSON.stringify({ ...data, data: searchResults(data) }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Error searching:', error);
    const errorMessage = error instanceof Error ? error.message : 'Failed to search';
    return new Response(
      JSON.stringify({ success: false, error: errorMessage }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
