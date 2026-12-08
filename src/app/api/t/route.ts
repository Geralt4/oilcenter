import { NextResponse } from 'next/server';
import { getAdmin } from '@/lib/auth/session';
import { ordersOpen } from '@/lib/commerce-flag';
import { readJsonLimited } from '@/lib/form-size';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { getSettings } from '@/lib/settings.server';
import { isBot, recordEvent, StatEvent } from '@/lib/stats';

/** Receives the storefront's statistics beacons (src/lib/track.ts). Always answers 204 (413 if oversized): the page never waits on it. */
export async function POST(request: Request) {
  const done = new Response(null, { status: 204 });
  try {
    const userAgent = request.headers.get('user-agent') ?? '';
    // robots, browsers that asked not to be tracked, and the owner's own visits are not counted
    if (isBot(userAgent) || request.headers.get('sec-gpc') === '1' || request.headers.get('dnt') === '1') return done;
    const ip = await clientIp();
    if (!(await rateLimit(`stats:${ip}`, 180, 5 * 60 * 1000)).ok) return done;

    // Largest valid StatEvent is `view` (path <= 200 chars, ref <= 300 chars, w <= 10000): <= 3.1 KB even if every char is \uXXXX-escaped.
    const body = await readJsonLimited(request, 4 * 1024);
    if (!body.ok) return body.tooLarge ? NextResponse.json({ error: 'too_large' }, { status: 413 }) : done;
    const event = StatEvent.safeParse(body.value);
    if (!event.success) return done;
    if (await getAdmin()) return done;

    const { storefront } = await getSettings();
    await recordEvent(event.data, { ip, userAgent, host: new URL(request.url).hostname, ordersEnabled: ordersOpen(storefront) });
  } catch (err) {
    console.error('[stats] could not record event', err);
  }
  return done;
}
