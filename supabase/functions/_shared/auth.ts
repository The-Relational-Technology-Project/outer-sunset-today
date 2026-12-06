// Write endpoints run with the service role, so every one of them must check a
// secret before touching the database. Accepts either the import key
// (IMPORT_API_KEY: automation, the scraper) or the admin password
// (ADMIN_PASSWORD: the steward's admin page).

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function isAuthorizedWrite(
  req: Request,
  body: { api_key?: unknown; password?: unknown } | null | undefined,
): boolean {
  const importKey = Deno.env.get('IMPORT_API_KEY');
  const adminPassword = Deno.env.get('ADMIN_PASSWORD');
  const offeredKey = req.headers.get('x-api-key') || (typeof body?.api_key === 'string' ? body.api_key : '');
  const offeredPassword = typeof body?.password === 'string' ? body.password : '';
  if (importKey && offeredKey && same(offeredKey, importKey)) return true;
  if (adminPassword && offeredPassword && same(offeredPassword, adminPassword)) return true;
  return false;
}

export function unauthorized(corsHeaders: Record<string, string>): Response {
  return new Response(
    JSON.stringify({ error: 'Unauthorized: send the import key as x-api-key (or api_key), or the admin password as password.' }),
    { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  );
}
