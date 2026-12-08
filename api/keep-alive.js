// Keeps the free-tier Supabase project from being paused for inactivity.
// Vercel Cron calls this once a day (schedule in vercel.json). It runs one tiny
// read against a publicly readable table, so the anon key is all it needs.
//
// This only PREVENTS a pause. A project that is already paused has to be
// restored by hand from the Supabase dashboard.

export async function GET() {
  const url = process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY;

  if (!url || !anonKey) {
    console.error("keep-alive: VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY is not set");
    return reply(500, false);
  }

  try {
    const res = await fetch(new URL("/rest/v1/reviews?select=id&limit=1", url), {
      headers: { apikey: anonKey },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Supabase responded ${res.status}: ${await res.text()}`);
    return reply(200, true);
  } catch (err) {
    // Non-2xx makes the run show up as failed in the Vercel logs.
    console.error("keep-alive: ping failed", err);
    return reply(503, false);
  }
}

function reply(status, ok) {
  return Response.json({ ok }, { status, headers: { "Cache-Control": "no-store" } });
}
