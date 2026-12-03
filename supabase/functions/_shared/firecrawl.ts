export const FIRECRAWL_V2 = 'https://api.firecrawl.dev/v2';

// v2 search nests web results under data.web, unlike v1's data array.
export function searchResults(payload: { data?: { web?: unknown[] } }): any[] {
  return Array.isArray(payload.data?.web) ? payload.data.web : [];
}

export async function readFirecrawlResponse(response: Response): Promise<any> {
  if (!response.ok) {
    const details = await response.text();
    console.error(`Firecrawl failed [${response.status}]: ${details}`);
    throw new Error(`Firecrawl [${response.status}]: ${details}`);
  }
  const data = await response.json();
  if (data.success === false) throw new Error(`Firecrawl: ${data.error || 'Request failed'}`);
  return data;
}