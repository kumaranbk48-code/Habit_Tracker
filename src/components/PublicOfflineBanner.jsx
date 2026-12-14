import { useEffect, useState } from 'react';
import { WifiOff } from 'lucide-react';

export default function PublicOfflineBanner({ className = '' }) {
  const [isOffline, setIsOffline] = useState(
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );

  useEffect(() => {
    const handleOffline = () => setIsOffline(true);
    const handleOnline = () => setIsOffline(false);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  if (!isOffline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 flex items-start gap-2.5 ${className}`.trim()}
    >
      <WifiOff size={16} className="text-amber-300 shrink-0 mt-0.5" />
      <span>
        You appear to be offline. Sign-in and online saves on the website require an active internet connection.
      </span>
    </div>
  );
}
