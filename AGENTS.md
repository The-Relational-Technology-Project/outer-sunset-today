# Project conventions

- Keep cross-source event identity and market-wide celebration consolidation in the shared event-identity helper used by all ingestion paths and admin duplicate review, so fixes apply to both new imports and existing rows.
- Normalize incoming event identity before storing it and fail closed when duplicate lookup fails, so publisher addresses and lookup failures do not create extra listings.
- Run identity regression tests with `bun test supabase/functions/_shared/event-identity.test.ts`.
- Only freshly parsed official iCal records with matching source URL, date, and title may overwrite existing event times; AI and aggregator imports remain fill-only to prevent guessed time changes.
- Public menu and news feeds share validation and Neighborhood API serialization in `_shared/public-feed*` and use anonymous read credentials with explicit field selection to preserve read policies and avoid exposing private data.
- Fetch pizza calendars through the shared Arizmendi parser using POST month/year and validate the returned month header; deterministic parsing avoids guessed toppings and month-boundary gaps.
- All Firecrawl callers use the shared v2 base URL and response helpers; unwrap search data.web and omit obsolete parsePDF options to keep the migration consistent.
- Every function that writes with the service role or spends scraping credits checks `isAuthorizedWrite` from `_shared/auth.ts` first (import key or admin password). A new write endpoint is never open.
- Dates and times are Pacific. Use `_shared/time.ts` (`pacificToday`, `pacificTimestamp`) instead of `new Date()` date math or offset-less timestamps; edge functions run in UTC.
- Anything an AI model reads (pages, flyers, pasted text) passes through `checkExtractedEvents` in `_shared/extracted-events.ts` before it is stored. A model is told to return no start time rather than guess one, and such events are dropped (import) or shown to the steward to fill in (quick add).
- The import is safe to repeat: it covers today through three weeks out, matches against what is already listed, and only fills missing fields. Keep it that way so it can run daily.
- Prefer a feed or exact markup over AI for any source that offers one (see `_shared/sfpl.ts`, `_shared/sunset-board.ts`). Read a page directly (`_shared/page-text.ts`) before reaching for Firecrawl.
- AI calls go through `_shared/ai.ts` so the model service can be changed with environment variables.
- Two specific street addresses are never treated as the same place on title similarity alone; cross-venue matching applies only when one side names an area.
