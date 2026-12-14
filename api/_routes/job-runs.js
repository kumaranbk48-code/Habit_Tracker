import supabase from './db-client.js';

/**
 * Records non-PII background job run heartbeats into `public.job_runs`.
 * Best-effort: tolerates test mocks or pre-hardening schemas gracefully.
 */
export async function recordJobRun({
  jobName,
  status = 'success',
  startedAt = new Date().toISOString(),
  finishedAt = new Date().toISOString(),
  processedCount = 0,
  sentCount = 0,
  failedCount = 0,
  skippedCount = 0,
  lagSeconds = 0,
  errorSummary = null,
}) {
  try {
    const query = supabase.from('job_runs');
    if (typeof query?.insert !== 'function') return { recorded: false };
    const { error } = await query.insert({
      job_name: String(jobName || 'unknown'),
      status: String(status || 'success'),
      started_at: startedAt,
      finished_at: finishedAt,
      processed_count: Math.max(0, Number(processedCount) || 0),
      sent_count: Math.max(0, Number(sentCount) || 0),
      failed_count: Math.max(0, Number(failedCount) || 0),
      skipped_count: Math.max(0, Number(skippedCount) || 0),
      lag_seconds: Math.max(0, Math.round(Number(lagSeconds) || 0)),
      error_summary: errorSummary ? String(errorSummary).slice(0, 500) : null,
    });
    if (error) return { recorded: false, error };
    return { recorded: true };
  } catch {
    return { recorded: false };
  }
}
