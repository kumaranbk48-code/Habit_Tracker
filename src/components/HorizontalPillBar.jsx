import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * HorizontalPillBar - Touch-friendly horizontal pill/tab container with:
 * - scroll-snap on mobile
 * - subtle right/left fade edges only when more items sit off-screen
 * - auto scroll-into-view when the selected item changes
 */
export default function HorizontalPillBar({ children, activeKey, className = '', innerClassName = '' }) {
  const scrollerRef = useRef(null);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);

  const syncFades = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (maxScroll <= 2) {
      setFadeLeft(false);
      setFadeRight(false);
      return;
    }
    setFadeLeft(el.scrollLeft > 2);
    setFadeRight(el.scrollLeft < maxScroll - 2);
  }, []);

  useEffect(() => {
    const rafId = requestAnimationFrame(syncFades);
    const el = scrollerRef.current;
    if (!el) return () => cancelAnimationFrame(rafId);

    let ro;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncFades);
      ro.observe(el);
      Array.from(el.children).forEach((child) => ro.observe(child));
    }

    let mo;
    if (typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(() => {
        if (ro) {
          ro.disconnect();
          ro.observe(el);
          Array.from(el.children).forEach((child) => ro.observe(child));
        }
        requestAnimationFrame(syncFades);
      });
      mo.observe(el, { childList: true, subtree: true, attributes: true });
    }

    window.addEventListener('resize', syncFades);
    el.addEventListener('scrollend', syncFades);
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(syncFades).catch(() => {});
    }

    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', syncFades);
      el.removeEventListener('scrollend', syncFades);
    };
  }, [children, syncFades]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const active = el.querySelector('[data-active="true"], [aria-selected="true"], [aria-pressed="true"]');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
    const rafId = requestAnimationFrame(syncFades);
    const timerId = setTimeout(syncFades, 320);
    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(timerId);
    };
  }, [activeKey, children, syncFades]);

  const maskImage = fadeLeft && fadeRight
    ? 'linear-gradient(to right, transparent 0px, black 16px, black calc(100% - 28px), transparent 100%)'
    : fadeRight
      ? 'linear-gradient(to right, black 0px, black calc(100% - 28px), transparent 100%)'
      : fadeLeft
        ? 'linear-gradient(to right, transparent 0px, black 16px, black 100%)'
        : undefined;

  return (
    <div className={`relative min-w-0 max-w-full ${className}`}>
      <div
        ref={scrollerRef}
        onScroll={syncFades}
        style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
        className={`flex items-center overflow-x-auto habiz-no-scrollbar snap-x snap-proximity ${innerClassName}`}
      >
        {children}
      </div>
      {fadeLeft && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-[#080d12]/80 to-transparent"
        />
      )}
      {fadeRight && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-9 bg-gradient-to-l from-[#080d12]/90 via-[#080d12]/45 to-transparent"
        />
      )}
    </div>
  );
}
