import { serve } from "https://deno.land/std@0.208.0/http/server.ts";

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...CORS } });

// This function is deployed without gateway JWT checks, so it has to verify the
// caller itself. Reading the token's payload is not verification: anyone can
// type one. Ask Supabase Auth whether the token is real, then require the owner,
// because a stranger who registers an account would also hold a real token.
const OWNER_ID = '4270c142-ea84-4362-8b18-597eb88229b0';
async function isOwner(req: Request): Promise<boolean> {
  try {
    const authorization = req.headers.get('authorization') || '';
    if (!authorization) return false;
    const r = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/user`, {
      headers: { authorization, apikey: Deno.env.get('SUPABASE_ANON_KEY') || '' },
    });
    if (!r.ok) return false;
    return (await r.json())?.id === OWNER_ID;
  } catch {
    return false;
  }
}

// Spot price from Yahoo Finance (server-side, avoids browser CORS).
async function yahooPrice(symbol: string): Promise<number | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } });
    const d = await r.json();
    return d?.chart?.result?.[0]?.meta?.regularMarketPrice ?? null;
  } catch { return null; }
}

serve(async (req) => {
  const url = new URL(req.url);
  const action = url.searchParams.get('action');

  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

  // ── SPOT PRICES ───────────────────────────────────────────────────────────
  // Left open: it calls only Yahoo, costs nothing, and exposes no user data.
  if (action === 'spot-prices') {
    try {
      // Copper HG=F quotes USD per avoirdupois pound → convert to troy oz.
      const [gold, silver, platinum, palladium, copperLb] = await Promise.all([
        yahooPrice('GC=F'), yahooPrice('SI=F'), yahooPrice('PL=F'),
        yahooPrice('PA=F'), yahooPrice('HG=F'),
      ]);
      const prices: Record<string, number> = {};
      if (gold)      prices.gold      = Math.round(gold * 100) / 100;
      if (silver)    prices.silver    = Math.round(silver * 100) / 100;
      if (platinum)  prices.platinum  = Math.round(platinum * 100) / 100;
      if (palladium) prices.palladium = Math.round(palladium * 100) / 100;
      if (copperLb)  prices.copper    = Math.round((copperLb / 14.5833) * 10000) / 10000;
      if (!Object.keys(prices).length) throw new Error('No prices returned from Yahoo Finance');
      return json(prices);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  }

  // ── PARSE INVOICE ─────────────────────────────────────────────────────────
  // Extraction, not valuation: the model only reads line items out of a
  // document the user supplied, and the app shows every row for review before
  // anything is saved. It is never asked what something is worth.
  if (action === 'parse-invoice' && req.method === 'POST') {
    if (!(await isOwner(req))) return json({ error: 'Sign in required.', items: [] }, 401);
    const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') || '';
    if (!ANTHROPIC_API_KEY) return json({ error: 'ANTHROPIC_API_KEY not configured.', items: [] }, 500);
    try {
      const { text, today: clientToday } = await req.json();
      if (typeof text !== 'string' || !text.trim()) return json({ error: 'No invoice text supplied.', items: [] }, 400);
      // Cap the input so a huge paste cannot run up a large bill.
      // Refuse rather than trim: a silent cut would drop line items.
      if (text.length > 60000) return json({ error: 'That invoice is too long to read in one go. Paste just the product lines.', items: [] }, 400);
      const body = text;
      const today = /^\d{4}-\d{2}-\d{2}$/.test(clientToday || '') ? clientToday : new Date().toISOString().split('T')[0];
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 8192,
          messages: [{
            role: 'user',
            content: `Extract all precious metals line items from this invoice. Copy the figures as printed — do not estimate, infer, or fill in a price that is not on the document. For each: metal (gold/silver/copper/platinum/palladium), product name, total troy ounces for the line, total cost USD, dealer, date (default ${today}). Weights must be in troy ounces, multiplied by the quantity ordered. Convert when the product is not sold by the troy ounce: 1 AVDP oz = 0.911458 troy oz, 1 AVDP pound = 14.5833 troy oz, 1 gram = 0.0321507 troy oz. Return ONLY a JSON array: [{"entry_date":"YYYY-MM-DD","metal":"","product":"","oz":0,"cost":0,"dealer":""}]. No other text.\n\n${body}`
          }]
        })
      });
      const data = await resp.json();
      if (data.error) return json({ error: data.error.message, items: [] }, 500);
      if (data.stop_reason === 'max_tokens') return json({ error: 'That invoice has too many items to read in one go. Paste it in two halves.', items: [] }, 422);
      let replyText = '';
      for (const block of (data.content || [])) if (block.type === 'text') replyText += block.text;
      const arrMatch = replyText.match(/\[[\s\S]*\]/);
      if (arrMatch) {
        try { return json({ items: JSON.parse(arrMatch[0]) }); } catch { return json({ error: 'The invoice could not be read cleanly. Try again, or paste just the product lines.', items: [] }, 502); }
      }
      return json({ items: [] });
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e), items: [] }, 500);
    }
  }

  // Note: a 'batch-product-prices' action used to live here. It asked the model
  // to web-search dealer sites and return prices, which were written straight
  // into the database as market values. Nothing in the app called it, it was
  // unauthenticated, and model-generated prices are exactly what should never
  // be treated as fact — so it was removed. Real prices are entered by hand
  // (mkt_price_per_oz) or come from the live spot feed above.

  return new Response('asset-tracker API', { headers: { 'content-type': 'text/plain', ...CORS } });
});
