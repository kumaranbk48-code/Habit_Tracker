import { useEffect, useState } from 'react';

function readMetrics() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const htmlStyle = window.getComputedStyle(document.documentElement);
  const bodyStyle = window.getComputedStyle(document.body);
  const headerEl = document.querySelector('header');
  const headerTop = headerEl ? Math.round(headerEl.getBoundingClientRect().top) : null;
  return {
    innerW: window.innerWidth,
    innerH: window.innerHeight,
    vvH: window.visualViewport ? Math.round(window.visualViewport.height) : null,
    sat: htmlStyle.getPropertyValue('--sat').trim() || '0px',
    sab: htmlStyle.getPropertyValue('--sab').trim() || '0px',
    htmlPT: htmlStyle.paddingTop,
    bodyPT: bodyStyle.paddingTop,
    headerTop,
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
  };
}

export default function LayoutDebugOverlay() {
  const [enabled] = useState(() => {
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).get('debug') === 'layout';
  });
  const [metrics, setMetrics] = useState(() => (enabled ? readMetrics() : null));

  useEffect(() => {
    if (!enabled) return;
    const update = () => setMetrics(readMetrics());
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, { passive: true });
    window.visualViewport?.addEventListener('resize', update);
    const interval = setInterval(update, 1000);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update);
      window.visualViewport?.removeEventListener('resize', update);
      clearInterval(interval);
    };
  }, [enabled]);

  if (!enabled || !metrics) return null;

  const hasOverflow = metrics.scrollW > metrics.clientW;

  return (
    <div
      data-testid="layout-debug-overlay"
      className="fixed bottom-2 right-2 z-[99999] pointer-events-none rounded-xl bg-black/85 border border-teal-500/40 px-2.5 py-2 text-[10px] leading-tight font-mono text-teal-200 shadow-lg backdrop-blur-sm space-y-0.5"
    >
      <div>vw/vh: {metrics.innerW}x{metrics.innerH} | vvH: {metrics.vvH ?? 'n/a'}</div>
      <div>--sat: {metrics.sat} | --sab: {metrics.sab}</div>
      <div>htmlPT: {metrics.htmlPT} | bodyPT: {metrics.bodyPT}</div>
      <div>headerTop: {metrics.headerTop ?? 'none'}px</div>
      <div className={hasOverflow ? 'text-rose-300 font-bold' : 'text-emerald-300'}>
        scrollW/clientW: {metrics.scrollW}/{metrics.clientW}
      </div>
    </div>
  );
}
