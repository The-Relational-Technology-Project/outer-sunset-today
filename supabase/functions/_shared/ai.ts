// One place that knows which model service reads pages and flyers. Today that
// is Lovable's AI gateway; to move off it, set AI_BASE_URL, AI_API_KEY and
// AI_MODEL to any OpenAI-compatible chat endpoint (for example Google's:
// https://generativelanguage.googleapis.com/v1beta/openai with a Gemini key
// and a current Gemini flash model). No other code changes.

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: unknown }

export class AiUnavailable extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export function aiConfigured(): boolean {
  return !!(Deno.env.get('AI_API_KEY') || Deno.env.get('LOVABLE_API_KEY'));
}

/** Send a chat request and return the reply text. Extra fields (tools, tool_choice) pass through. */
export async function chat(
  messages: ChatMessage[],
  options: { temperature?: number; max_tokens?: number; extra?: Record<string, unknown> } = {},
): Promise<{ text: string; raw: any }> {
  const ownKey = Deno.env.get('AI_API_KEY');
  const key = ownKey || Deno.env.get('LOVABLE_API_KEY');
  if (!key) throw new AiUnavailable('No AI key configured (AI_API_KEY or LOVABLE_API_KEY)', 500);
  const base = (ownKey && Deno.env.get('AI_BASE_URL')) || 'https://ai.gateway.lovable.dev/v1';
  const model = (ownKey && Deno.env.get('AI_MODEL')) || 'google/gemini-2.5-flash';

  const response = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      temperature: options.temperature ?? 0.1,
      max_tokens: options.max_tokens ?? 8192,
      ...(options.extra || {}),
    }),
  });
  if (!response.ok) {
    throw new AiUnavailable(`AI request failed [${response.status}]: ${(await response.text()).slice(0, 500)}`, response.status);
  }
  const raw = await response.json();
  return { text: raw.choices?.[0]?.message?.content ?? '', raw };
}
