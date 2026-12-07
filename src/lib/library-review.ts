export const renditionLabels = {
  square: 'Square · 1:1',
  feed45: 'Feed · 4:5',
  vertical: 'Stories · 9:16',
  reels: 'Reels · 9:16',
};
export const campaignFormats = ['square', 'feed45', 'vertical', 'reels'] as const;
export type CampaignFormat = typeof campaignFormats[number];
export type LibraryView = 'review' | 'feedback' | 'approved' | 'all';
export type LibraryRange = 'week' | 'all';

const pacificDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });

export function libraryWeek(now = new Date()) {
  const monday = new Date(pacificDate.format(now) + 'T00:00:00Z');
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const nextMonday = new Date(monday);
  nextMonday.setUTCDate(monday.getUTCDate() + 7);
  const from = monday.toISOString().slice(0, 10);
  const until = nextMonday.toISOString().slice(0, 10);
  return (timestamp: string | undefined) => {
    const date = new Date(timestamp || '');
    if (!Number.isFinite(date.getTime())) return false;
    const day = pacificDate.format(date);
    return day >= from && day < until;
  };
}

export function assetLibraryPath(view: LibraryView, range: LibraryRange, query = '', scope: 'mine' | 'all' = 'mine') {
  const params = new URLSearchParams({ view });
  if (query) params.set('q', query);
  if (range === 'all') params.set('date', 'all');
  if (view === 'feedback' && scope === 'all') params.set('scope', 'all');
  return '/?' + params;
}

export function libraryFilters(url: URL) {
  const params = url.searchParams;
  const view = params.get('view');
  const query = params.get('q') || '';
  // Existing shared folder links used q and a fragment, before the Library had filters.
  const legacyLink = !view && Boolean(query || url.hash);
  return {
    view: (view === 'all' || view === 'feedback' || view === 'approved' ? view : legacyLink ? 'all' : 'review') as LibraryView,
    range: (params.get('date') === 'all' || legacyLink ? 'all' : 'week') as LibraryRange,
    q: query,
    scope: (params.get('scope') === 'all' ? 'all' : 'mine') as 'mine' | 'all',
  };
}

export function libraryReturnPath(value: string | null) {
  try {
    const url = new URL(value || '/', 'https://local.invalid');
    if (url.origin === 'https://local.invalid' && url.pathname === '/') return url.pathname + url.search + url.hash;
  } catch { /* Fall back to the Library when a saved link is invalid. */ }
  return '/';
}

export function feedbackPath(assetId: string, returnPath: string) {
  return `/a/${encodeURIComponent(assetId)}?${new URLSearchParams({ library: returnPath })}#fpH`;
}
