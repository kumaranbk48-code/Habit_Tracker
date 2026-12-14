import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { getUserTimeZone } from './date-utils.js';
import { normalizeSafeHttpUrl, validatePushSubscriptionPayload } from '../../src/lib/safeUrl.js';

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token' });

  try {
    if (req.method === 'POST') {
      const { subscription, timezone: rawTz } = req.body ?? {};
      const validation = validatePushSubscriptionPayload(subscription);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      const timeZone = getUserTimeZone({ headers: req.headers }, { user_metadata: { timezone: rawTz } });
      const nowIso = new Date().toISOString();

      // Check endpoint ownership before writing so account B can never silently overwrite account A's row.
      const lookupQuery = supabase
        .from('push_subscriptions')
        .select('id, user_id');

      if (typeof lookupQuery?.eq === 'function' && typeof lookupQuery?.maybeSingle === 'function') {
        const { data: existing, error: lookupErr } = await lookupQuery
          .eq('endpoint', validation.endpoint)
          .maybeSingle();

        if (lookupErr) {
          console.error('[/api/push-subscribe] lookup error:', lookupErr);
          return res.status(500).json({ error: 'Failed to verify push subscription' });
        }

        if (existing) {
          if (existing.user_id !== user.id) {
            return res.status(409).json({
              error: 'Push endpoint is registered to another account. Reset notifications on this device before subscribing.',
              code: 'ENDPOINT_OWNER_MISMATCH',
            });
          }

          let { error: updErr } = await supabase
            .from('push_subscriptions')
            .update({ subscription: validation.subscription, timezone: timeZone, updated_at: nowIso })
            .eq('id', existing.id)
            .eq('user_id', user.id);

          if (updErr && /timezone|updated_at/i.test(updErr.message || '')) {
            const fallbackUpd = await supabase
              .from('push_subscriptions')
              .update({ subscription: validation.subscription })
              .eq('id', existing.id)
              .eq('user_id', user.id);
            updErr = fallbackUpd.error;
          }

          if (updErr) {
            console.error('[/api/push-subscribe] update error:', updErr);
            return res.status(500).json({ error: 'Failed to update push subscription' });
          }

          return res.status(200).json({ ok: true, updated: true });
        }

        let { error: insErr } = await supabase
          .from('push_subscriptions')
          .insert({
            user_id: user.id,
            endpoint: validation.endpoint,
            subscription: validation.subscription,
            timezone: timeZone,
            updated_at: nowIso,
          });

        if (insErr && /timezone|updated_at/i.test(insErr.message || '')) {
          const fallbackIns = await supabase
            .from('push_subscriptions')
            .insert({
              user_id: user.id,
              endpoint: validation.endpoint,
              subscription: validation.subscription,
            });
          insErr = fallbackIns.error;
        }

        if (insErr) {
          if (insErr.code === '23505') {
            return res.status(409).json({
              error: 'Push endpoint is already registered. Please retry or reset notifications.',
              code: 'ENDPOINT_OWNER_MISMATCH',
            });
          }
          console.error('[/api/push-subscribe] insert error:', insErr);
          return res.status(500).json({ error: 'Failed to save push subscription' });
        }

        return res.status(200).json({ ok: true, created: true });
      }

      const { error } = await supabase
        .from('push_subscriptions')
        .insert({
          user_id: user.id,
          endpoint: validation.endpoint,
          subscription: validation.subscription,
        });

      if (error) {
        console.error('[/api/push-subscribe] POST error:', error);
        return res.status(500).json({ error: 'Failed to save push subscription' });
      }

      return res.status(200).json({ ok: true });
    }

    if (req.method === 'DELETE') {
      const { endpoint } = req.body ?? {};
      const urlCheck = normalizeSafeHttpUrl(endpoint, { allowHttp: false, maxLength: 2048 });
      if (!urlCheck.valid) {
        return res.status(400).json({ error: 'Valid https endpoint is required' });
      }

      const { error } = await supabase
        .from('push_subscriptions')
        .delete()
        .eq('user_id', user.id)
        .eq('endpoint', urlCheck.url);

      if (error) {
        console.error('[/api/push-subscribe] DELETE error:', error);
        return res.status(500).json({ error: 'Failed to remove push subscription' });
      }

      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[/api/push-subscribe] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
