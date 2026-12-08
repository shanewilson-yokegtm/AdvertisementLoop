import { NextResponse, type NextRequest } from 'next/server';
import { currentMember, serviceClient } from '@/lib/supabase/server';
import { ApiError, type Actor } from '@/lib/server/api';
import { handleWeeklyReview } from '@/lib/server/weekly-review';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;
async function run(req: NextRequest, ctx: { params: Promise<{ path?: string[] }> }) {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    if (req.method !== 'GET' && req.headers.get('origin') !== req.nextUrl.origin)
      return NextResponse.json({ error: 'forbidden', message: 'Same-origin request required' }, { status: 403, headers });
    const member = await currentMember();
    if (!member) return NextResponse.json({ error: 'unauthenticated' }, { status: 401, headers });
    let body = null;
    if (req.method !== 'GET') {
      const raw = await req.text();
      if (Buffer.byteLength(raw) > 1_000_000) return NextResponse.json({ error: 'too_large' }, { status: 413, headers });
      try { body = raw ? JSON.parse(raw) : {}; } catch { return NextResponse.json({ error: 'invalid_json' }, { status: 400, headers }); }
    }
    const { path = [] } = await ctx.params;
    const data = await handleWeeklyReview(serviceClient(), member as Actor, req.method, path, body, req.nextUrl.searchParams, { appUrl: process.env.APP_URL || req.nextUrl.origin });
    return NextResponse.json(data, { headers });
  } catch (e) {
    if (e instanceof ApiError) return NextResponse.json({ error: e.code, message: e.message }, { status: e.status, headers });
    return NextResponse.json({ error: 'unavailable', message: 'Weekly Review is unavailable. Check that its database update is applied.' }, { status: 503, headers });
  }
}
export const GET = run;
export const POST = run;
