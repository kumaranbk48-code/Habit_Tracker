import { useEffect, useRef, useState } from 'react';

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

  const syncFades = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 4) {
      setFadeLeft(false);
      setFadeRight(false);
      return;
    }
    setFadeLeft(el.scrollLeft > 4);
    setFadeRight(el.scrollLeft < maxScroll - 4);
  };

  useEffect(() => {
    syncFades();
    const el = scrollerRef.current;
    if (!el) return;
    let ro;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncFades);
      ro.observe(el);
    }
    window.addEventListener('resize', syncFades);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncFades);
    };
  }, [children]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const active = el.querySelector('[data-active="true"], [aria-selected="true"], [aria-pressed="true"]');
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    }
    syncFades();
  }, [activeKey]);

  return (
    <div className={`relative min-w-0 max-w-full ${className}`}>
      <div
        ref={scrollerRef}
        onScroll={syncFades}
        className={`flex items-center overflow-x-auto habiz-no-scrollbar snap-x snap-proximity ${innerClassName}`}
      >
        {children}
      </div>
      {fadeLeft && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 w-5 bg-gradient-to-r from-[#080d12] to-transparent"
        />
      )}
      {fadeRight && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-[#080d12] to-transparent"
        />
      )}
    </div>
  );
}
