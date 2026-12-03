import { expect, test } from 'bun:test';
import { FIRECRAWL_V2, readFirecrawlResponse, searchResults } from './firecrawl.ts';

test('all shared Firecrawl requests target v2', () => {
  expect(FIRECRAWL_V2).toBe('https://api.firecrawl.dev/v2');
});
test('v2 web search content is not lost in the new envelope', () => {
  expect(searchResults({ data: { web: [{ url: 'https://example.org', markdown: 'Neighborhood event' }] } })).toEqual([{ url: 'https://example.org', markdown: 'Neighborhood event' }]);
});
test('provider status and failure details survive failed responses', async () => {
  await expect(readFirecrawlResponse(new Response('Invalid parameter', { status: 400 }))).rejects.toThrow('Firecrawl [400]: Invalid parameter');
});