import { useState, useEffect, useCallback } from 'react';
import {
  isNative,
  checkNativePermission,
  requestNativeNotificationPermission,
  openAppNotificationSettings,
} from '../lib/nativeNotifications';

const VAPID_PUBLIC_KEY = import.meta?.env?.VITE_VAPID_PUBLIC_KEY;

function urlBase64ToUint8Array(base64String) {
  if (!base64String || typeof base64String !== 'string') return null;
  try {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
    return outputArray;
  } catch {
    return null;
  }
}

export function usePushNotifications(session) {
  const [permission, setPermission] = useState(() => {
    if (isNative) return 'default';
    return typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'denied';
  });
  const [swRegistration, setSwRegistration] = useState(null);
  const [subscribed, setSubscribed] = useState(false);
  const [swReady, setSwReady] = useState(false);
  const [permissionError, setPermissionError] = useState('');
  const [needsNotificationSettings, setNeedsNotificationSettings] = useState(false);

  const refreshNativePermission = useCallback(async () => {
    if (!isNative) return 'default';
    const status = await checkNativePermission();
    setPermission(status);
    setSubscribed(status === 'granted');
    setSwReady(true);
    if (status === 'granted') {
      setPermissionError('');
      setNeedsNotificationSettings(false);
    } else if (status === 'denied') {
      setNeedsNotificationSettings(true);
    }
    return status;
  }, []);

  // Initialize permissions, resume recheck (native), and service worker (web)
  useEffect(() => {
    if (isNative) {
      refreshNativePermission();

      const handleResume = () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        refreshNativePermission();
      };

      if (typeof window !== 'undefined') {
        window.addEventListener('focus', handleResume);
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleResume);
        document.addEventListener('resume', handleResume);
      }

      return () => {
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', handleResume);
        }
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleResume);
          document.removeEventListener('resume', handleResume);
        }
      };
    }

    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined;

    navigator.serviceWorker.register('/sw.js')
      .then(reg => {
        setSwRegistration(reg);
        setSwReady(true);

        // Check if already subscribed
        if (reg.pushManager) {
          reg.pushManager.getSubscription().then(sub => {
            setSubscribed(!!sub);
          }).catch(() => {});
        }
      })
      .catch(err => console.warn('[SW] Registration failed:', err));
  }, [refreshNativePermission]);

  const openNotificationSettings = useCallback(async () => {
    if (!isNative) return false;
    return openAppNotificationSettings();
  }, []);

  const requestPermissionWithResult = useCallback(async () => {
    if (isNative) {
      try {
        const result = await requestNativeNotificationPermission();
        const nextStatus = result?.granted ? 'granted' : (result?.status || 'default');
        setPermission(nextStatus);
        setSubscribed(Boolean(result?.granted));
        if (result?.granted) {
          setPermissionError('');
          setNeedsNotificationSettings(false);
          return { granted: true, status: 'granted', canOpenSettings: false, error: null };
        }
        const errMsg = result?.error || (
          nextStatus === 'denied'
            ? 'Notifications are blocked in Android Settings.'
            : 'Notification permission was not granted.'
        );
        setPermissionError(errMsg);
        setNeedsNotificationSettings(Boolean(result?.canOpenSettings));
        return {
          granted: false,
          status: nextStatus,
          canOpenSettings: Boolean(result?.canOpenSettings),
          error: errMsg,
        };
      } catch (err) {
        const errMsg = err?.message || 'Could not request notification permission.';
        setPermissionError(errMsg);
        setNeedsNotificationSettings(true);
        return {
          granted: false,
          status: 'default',
          canOpenSettings: true,
          error: errMsg,
        };
      }
    }

    if (typeof window === 'undefined' || !('Notification' in window)) {
      return { granted: false, status: 'denied', canOpenSettings: false, error: 'Notifications are not supported.' };
    }

    try {
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result !== 'granted') {
        return { granted: false, status: result, canOpenSettings: false, error: null };
      }

      const reg = swRegistration || (await navigator.serviceWorker?.ready);
      if (!reg || !session) return { granted: true, status: 'granted', canOpenSettings: false, error: null };

      // If VAPID key is configured, subscribe to PushManager
      const appServerKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
      if (appServerKey && reg.pushManager) {
        try {
          let sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: appServerKey,
          });

          const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
          let subRes = await fetch('/api/push-subscribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${session.access_token}`,
              'x-timezone': tz,
            },
            body: JSON.stringify({ subscription: sub.toJSON(), timezone: tz }),
          });

          // Shared browser device/account change: rotate stale PushManager subscription explicitly
          if (subRes.status === 409) {
            await sub.unsubscribe().catch(() => false);
            sub = await reg.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: appServerKey,
            });
            subRes = await fetch('/api/push-subscribe', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${session.access_token}`,
                'x-timezone': tz,
              },
              body: JSON.stringify({ subscription: sub.toJSON(), timezone: tz }),
            });
          }

          if (!subRes.ok) {
            setSubscribed(false);
            return { granted: false, status: 'granted', canOpenSettings: false, error: 'Failed to register push subscription.' };
          }

          setSubscribed(true);
        } catch (subErr) {
          console.warn('[Push] PushManager subscribe failed, falling back to local notifications:', subErr);
        }
      }

      return { granted: true, status: 'granted', canOpenSettings: false, error: null };
    } catch (err) {
      console.error('[Push] Subscribe error:', err);
      return { granted: false, status: 'default', canOpenSettings: false, error: err?.message || 'Could not enable notifications.' };
    }
  }, [swRegistration, session]);

  const requestPermissionAndSubscribe = useCallback(async () => {
    const res = await requestPermissionWithResult();
    return Boolean(res?.granted);
  }, [requestPermissionWithResult]);

  const unsubscribe = useCallback(async () => {
    if (isNative) {
      setSubscribed(false);
      setPermission('default');
      return;
    }

    if (!swRegistration || !session) return;
    try {
      const sub = await swRegistration.pushManager?.getSubscription();
      if (sub) {
        await sub.unsubscribe();
        await fetch('/api/push-subscribe', {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        }).catch(() => {});
      }
    } catch {}
    setSubscribed(false);
  }, [swRegistration, session]);

  // Schedule local reminders via SW message fallback
  const scheduleLocalReminders = useCallback((reminders) => {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready.then((reg) => {
      const target = reg.active || navigator.serviceWorker.controller;
      if (target) {
        target.postMessage({
          type: 'SCHEDULE_LOCAL_REMINDERS',
          reminders,
        });
      }
    }).catch(() => {});
  }, []);

  return {
    permission,
    subscribed,
    swReady,
    permissionError,
    needsNotificationSettings,
    requestPermissionAndSubscribe,
    requestPermissionWithResult,
    openNotificationSettings,
    refreshNativePermission,
    unsubscribe,
    scheduleLocalReminders,
  };
}
