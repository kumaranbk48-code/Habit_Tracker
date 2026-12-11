/**
 * Runs a single sequenced `/api/reports` fetch, clearing stale data immediately,
 * aborting any superseded in-flight request, and ignoring out-of-order responses.
 */
export async function runSequencedReportFetch({
  url,
  token,
  fetchSeqRef,
  abortCtrlRef,
  setData,
  setLoading,
  setFetchError,
  fetchImpl = globalThis.fetch,
}) {
  if (!url || !token || typeof fetchImpl !== 'function') return;

  const seq = ++fetchSeqRef.current;
  if (abortCtrlRef.current) {
    abortCtrlRef.current.abort();
  }
  const controller = new AbortController();
  abortCtrlRef.current = controller;

  setData(null);
  setLoading(true);
  setFetchError('');

  try {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });

    if (seq !== fetchSeqRef.current) return;

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      setFetchError(errData.error || 'Failed to load report data.');
      setData(null);
      return;
    }

    const json = await res.json();
    if (seq !== fetchSeqRef.current) return;
    setData(json);
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== fetchSeqRef.current) return;
    console.error(err);
    setFetchError('Network error — check your connection.');
    setData(null);
  } finally {
    if (seq === fetchSeqRef.current) {
      setLoading(false);
    }
  }
}
