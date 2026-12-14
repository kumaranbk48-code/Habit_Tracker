import { fetchSharedJson } from './sharedDataStore.js';

/**
 * Fetches all pages from a bounded array GET endpoint (e.g., `/api/tracking`).
 * Keeps paging until a batch returns fewer rows than `pageSize` or `X-Total-Count` is met.
 * When `sharedOptions.shared` is true, page 1 uses `fetchSharedJson` so concurrent
 * startup consumers share an owner-scoped cache entry without duplicate requests.
 */
export async function fetchAllPaginated(url, init = {}, fetchImpl = fetch, pageSize = 1000, sharedOptions = null) {
  const allItems = [];
  let offset = 0;

  if (sharedOptions?.shared) {
    const firstRes = await fetchSharedJson(url, {
      accessToken: sharedOptions.accessToken || '',
      userId: sharedOptions.userId ?? null,
      headers: init?.headers || sharedOptions.headers || {},
      force: Boolean(sharedOptions.force),
      fetchImpl: fetchImpl === fetch ? null : fetchImpl,
    });
    if (!firstRes.ok) {
      return { ok: false, status: firstRes.status, data: [], errorData: firstRes.errorData || {} };
    }

    const firstBatch = firstRes.data;
    if (!Array.isArray(firstBatch)) {
      return { ok: true, status: firstRes.status, data: firstBatch, errorData: null };
    }

    allItems.push(...firstBatch);

    const totalHeader = firstRes.headers?.totalCount;
    const totalCount = totalHeader !== null && totalHeader !== undefined ? parseInt(totalHeader, 10) : NaN;
    const hasMore = Number.isFinite(totalCount)
      ? allItems.length < totalCount
      : firstBatch.length >= pageSize;
    if (!hasMore) {
      return { ok: true, status: firstRes.status || 200, data: allItems, errorData: null };
    }

    offset = firstBatch.length;
  }

  while (true) {
    const sep = url.includes('?') ? '&' : '?';
    const pageUrl = `${url}${sep}limit=${pageSize}&offset=${offset}`;
    const res = await fetchImpl(pageUrl, init);

    if (!res.ok) {
      const errorData = await res.json().catch(() => ({}));
      return { ok: false, status: res.status, data: [], errorData };
    }

    const batch = await res.json();
    if (!Array.isArray(batch)) {
      return { ok: true, status: res.status, data: batch, errorData: null };
    }

    allItems.push(...batch);

    const totalHeader = res.headers?.get?.('X-Total-Count');
    const totalCount = totalHeader !== null && totalHeader !== undefined ? parseInt(totalHeader, 10) : NaN;
    if (batch.length < pageSize || (Number.isFinite(totalCount) && allItems.length >= totalCount)) {
      break;
    }

    offset += pageSize;
  }

  return { ok: true, status: 200, data: allItems, errorData: null };
}

