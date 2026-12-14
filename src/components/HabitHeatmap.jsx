import { useState, useMemo, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Activity, Flame, Sparkles } from 'lucide-react';
import { computeHeatmapCellStats, getHeatmapLevel } from '../lib/habitEligibility';
import { buildTrailing365MonthsData } from '../lib/heatmapUtils';

export { buildTrailing365MonthsData };

export default function HabitHeatmap({ data = {}, totalHabits = 0 }) {
  const [tooltip, setTooltip] = useState(null);
  const scrollContainerRef = useRef(null);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const handlePointerDown = (e) => {
      if (!e.target?.closest?.('.heatmap-cell')) {
        setTooltip(null);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, []);

  const todayYMD = useMemo(() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }, []);

  const monthsData = useMemo(() => buildTrailing365MonthsData(new Date()), []);

  // Keep today's cell (on the right edge) visible initially on narrow screens
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (el.scrollWidth > el.clientWidth) {
      el.scrollLeft = el.scrollWidth - el.clientWidth;
    }
  }, [monthsData]);

  const totalCompletions = useMemo(() =>
    Object.values(data).reduce((s, d) => s + (d?.completed || 0), 0), [data]);

  const activeDays = useMemo(() =>
    Object.values(data).filter(d => d?.completed > 0).length, [data]);

  // Color classes for cells matching the HabiZ dark teal palette
  const getCellColorClass = (lvl) => {
    switch (lvl) {
      case 1:
        return 'bg-teal-950/80 border-teal-800/40 hover:bg-teal-900';
      case 2:
        return 'bg-teal-800/70 border-teal-600/40 hover:bg-teal-700';
      case 3:
        return 'bg-teal-600/90 border-teal-400/50 hover:bg-teal-500';
      case 4:
        return 'bg-[#2dd4bf] border-teal-300 shadow-[0_0_8px_rgba(45,212,191,0.4)] hover:brightness-110';
      default:
        return 'bg-white/[0.04] border-white/[0.04] hover:border-white/20';
    }
  };

  return (
    <div className="habiz-panel p-4 sm:p-6 rounded-3xl relative overflow-hidden border border-white/[0.06] shadow-xl space-y-5 w-full min-w-0">
      {/* Ambient background glow */}
      <div className="absolute -left-12 -top-12 w-48 h-48 bg-teal-500/10 blur-3xl rounded-full pointer-events-none" />

      {/* Header aligned with dashboard cards */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 relative z-10">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-teal-500/15 border border-teal-500/30 flex items-center justify-center text-teal-400 flex-shrink-0">
            <Activity size={20} />
          </div>
          <div>
            <h2 className="text-base sm:text-lg font-extrabold text-white tracking-tight leading-tight">
              Yearly Habit Activity
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Last 12 months • 365 days of consistency
            </p>
          </div>
        </div>

        {/* Metric Badges */}
        <div className="flex items-center gap-2.5 flex-wrap">
          <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-teal-950/60 border border-teal-500/30 text-teal-300 text-xs font-semibold">
            <Sparkles size={13} className="text-teal-400" />
            <span className="font-mono font-bold">{totalCompletions.toLocaleString()}</span>
            <span>{totalCompletions === 1 ? 'completion' : 'completions'}</span>
          </div>

          <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/[0.03] border border-white/[0.06] text-slate-300 text-xs font-semibold">
            <Flame size={13} className="text-amber-400" />
            <span className="font-mono font-bold text-white">{activeDays}</span>
            <span>{activeDays === 1 ? 'active day' : 'active days'}</span>
          </div>
        </div>
      </div>

      {/* Heatmap Matrix Oldest-to-Newest (Left to Right) */}
      <div ref={scrollContainerRef} className="overflow-x-auto pb-2 relative z-10 custom-scrollbar">
        <div className="min-w-max flex justify-start lg:justify-center gap-3 sm:gap-4 lg:gap-5 items-start mx-auto px-1">
          {monthsData.map((m) => (
            <div key={`${m.year}-${m.month}`} className="flex flex-col items-center">
              <div className="flex" style={{ gap: '3px' }}>
                {m.weeks.map((week, wi) => (
                  <div key={wi} className="flex flex-col" style={{ gap: '3px' }}>
                    {week.map((date, di) => {
                      if (!date) return <div key={di} style={{ width: 11, height: 11 }} />;
                      const dayData = data[date];
                      const { completed, total: effectiveTotal, pct } = computeHeatmapCellStats(dayData, totalHabits);
                      const level = getHeatmapLevel(completed, effectiveTotal);
                      const colorClass = getCellColorClass(level);
                      const isToday = date === todayYMD;
                      const selectCell = (el) => {
                        setTooltip({
                          date,
                          completed,
                          total: effectiveTotal,
                          pct,
                          rect: el.getBoundingClientRect(),
                        });
                      };

                      return (
                        <div
                          key={di}
                          data-date={date}
                          data-today={isToday ? 'true' : undefined}
                          aria-label={`${date}: ${completed} of ${effectiveTotal} habits (${pct}%)`}
                          className={`heatmap-cell border transition-transform duration-150 cursor-pointer ${colorClass} ${isToday ? 'ring-1 ring-teal-300 ring-offset-1 ring-offset-[#0b131a]' : ''}`}
                          style={{
                            width: 11,
                            height: 11,
                            borderRadius: 2.5,
                          }}
                          onClick={(e) => selectCell(e.currentTarget)}
                          onPointerEnter={(e) => {
                            if (e.pointerType !== 'mouse') return;
                            selectCell(e.currentTarget);
                          }}
                          onPointerLeave={(e) => {
                            if (e.pointerType !== 'mouse') return;
                            setTooltip(null);
                          }}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
              <div className="text-[11px] text-slate-400 font-semibold mt-2.5 text-center w-full">
                {m.label}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Footer Strip with Subtitle and Sleek Legend */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-white/[0.05] relative z-10">
        <p className="text-xs text-slate-400">
          Showing daily completion density across the past year.
        </p>

        {/* Modern Pill Legend */}
        <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/[0.03] border border-white/[0.06] self-start sm:self-auto">
          <span className="text-[10px] font-semibold text-slate-400">Less</span>
          {[0, 1, 2, 3, 4].map((lvl) => (
            <div
              key={lvl}
              className={`border transition-transform cursor-default ${getCellColorClass(lvl)}`}
              style={{ width: 11, height: 11, borderRadius: 2.5 }}
            />
          ))}
          <span className="text-[10px] font-semibold text-slate-400">More</span>
        </div>
      </div>

      {/* Viewport-Safe Floating Tooltip with Portal to document.body */}
      {tooltip && typeof document !== 'undefined' && createPortal(
        (() => {
          const [y, m, d] = tooltip.date.split('-').map(Number);
          const dateObj = new Date(y, m - 1, d);
          const formattedDate = dateObj.toLocaleDateString('en-US', {
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          });

          const tooltipWidth = 230;
          const tooltipHeight = 68;
          let top = tooltip.rect.top - tooltipHeight - 10;
          if (top < 10) {
            top = tooltip.rect.bottom + 10;
          }
          let left = tooltip.rect.left + tooltip.rect.width / 2 - tooltipWidth / 2;
          if (left < 10) left = 10;
          if (left + tooltipWidth > window.innerWidth - 10) {
            left = window.innerWidth - tooltipWidth - 10;
          }

          return (
            <div
              className="fixed z-50 p-3 bg-[#0b131a]/95 backdrop-blur-md text-white rounded-2xl shadow-2xl border border-teal-500/30 text-xs pointer-events-none"
              style={{ left: `${left}px`, top: `${top}px`, width: `${tooltipWidth}px`, whiteSpace: 'normal' }}
            >
              <div className="font-bold text-white tracking-tight flex items-center justify-between">
                <span>{formattedDate}</span>
                {tooltip.completed > 0 && (
                  <span className="text-[10px] px-2 py-0.5 rounded-md bg-teal-500/20 text-teal-300 font-mono font-bold border border-teal-500/30">
                    {tooltip.pct}%
                  </span>
                )}
              </div>
              <div className="mt-1.5 flex items-center gap-2 text-slate-300">
                <span className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${
                  tooltip.completed > 0 ? 'bg-teal-400 shadow-[0_0_6px_rgba(45,212,191,0.8)]' : 'bg-slate-600'
                }`} />
                <span className="font-semibold text-[11px] text-white truncate">
                  {tooltip.completed > 0
                    ? `${tooltip.completed} ${tooltip.completed === 1 ? 'completion' : 'completions'}`
                    : 'No completions recorded'}
                </span>
                {tooltip.total > 0 && (
                  <span className="text-slate-400 text-[10px] flex-shrink-0">
                    ({tooltip.completed}/{tooltip.total} habits)
                  </span>
                )}
              </div>
            </div>
          );
        })(),
        document.body
      )}
    </div>
  );
}
