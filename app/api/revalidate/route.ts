/**
 * On-demand Cache Revalidation Endpoint
 * GET /api/revalidate?secret=xxx&path=/
 */
import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath, revalidateTag } from 'next/cache';
import { CACHE_TAGS } from '@/lib/cache/invalidation.service';
import { schedulePurgeWarm } from '@/lib/cache/warm-after-purge';

export async function GET(request: NextRequest) {
  const secret = request.nextUrl.searchParams.get('secret');
  const path = request.nextUrl.searchParams.get('path') || '/';
  const tag = request.nextUrl.searchParams.get('tag');

  // Verify secret
  if (secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Invalid secret' }, { status: 401 });
  }

  try {
    const results: string[] = [];

    if (tag) {
      revalidateTag(tag);
      results.push(`tag:${tag}`);
    }

    // #524: every path form here can reach the ranking pages ('/' is the default), and they read
    // the board from the `rankings` data cache; purge it too, or the page re-renders the old board.
    if (tag !== CACHE_TAGS.RANKINGS) {
      revalidateTag(CACHE_TAGS.RANKINGS);
      results.push(`tag:${CACHE_TAGS.RANKINGS}`);
    }

    if (path === 'all') {
      // Revalidate all common paths
      const paths = ['/', '/en', '/news', '/whats-new', '/tools', '/rankings'];
      for (const p of paths) {
        revalidatePath(p, 'layout');
        results.push(p);
      }
    } else {
      revalidatePath(path, 'layout');
      results.push(path);
    }

    // #499: re-request the purged public pages once this response closes; never fails the purge.
    schedulePurgeWarm('api/revalidate');

    return NextResponse.json({
      success: true,
      revalidated: results,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    return NextResponse.json({
      error: 'Revalidation failed',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}
