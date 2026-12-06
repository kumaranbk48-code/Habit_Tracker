import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, X } from 'lucide-react';

/**
 * Reusable accessible confirmation dialog in the HabiZ teal-on-dark design.
 * Focuses Cancel by default, traps keyboard Tab navigation, closes on Escape,
 * and disables actions while `loading` is true to prevent duplicate submissions.
 */
export default function ConfirmDialog({
  open,
  isOpen,
  onClose,
  onConfirm,
  title = 'Confirm Action',
  message = '',
  cancelLabel = 'Cancel',
  confirmLabel = 'Delete',
  destructive = true,
  loading = false,
  triggerElement = null,
}) {
  const resolvedOpen = Boolean(open ?? isOpen);
  const dialogRef = useRef(null);
  const cancelBtnRef = useRef(null);

  useEffect(() => {
    if (!resolvedOpen) return undefined;

    const previousFocus = triggerElement || (typeof document !== 'undefined' ? document.activeElement : null);
    const dialog = dialogRef.current;

    const timer = setTimeout(() => {
      if (cancelBtnRef.current && typeof cancelBtnRef.current.focus === 'function') {
        cancelBtnRef.current.focus();
      }
    }, 0);

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (!loading && onClose) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
        return;
      }

      if (e.key === 'Tab' && dialog) {
        const focusable = Array.from(
          dialog.querySelectorAll('button:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])')
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', handleKeyDown, true);
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus();
      }
    };
  }, [resolvedOpen, onClose, loading, triggerElement]);

  if (!resolvedOpen || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/70 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget && !loading && onClose) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-message"
        className="w-full sm:max-w-md bg-white dark:bg-[#1a2129] rounded-t-3xl sm:rounded-2xl border border-[#e2e8ec] dark:border-[#2a343d] shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-6 sm:py-4 border-b border-[#e2e8ec] dark:border-[#2a343d]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className={`w-8 h-8 rounded-xl flex items-center justify-center flex-shrink-0 ${
              destructive
                ? 'bg-red-500/15 text-red-400 border border-red-500/30'
                : 'bg-[#178274]/15 text-[#5fae9e] border border-[#178274]/30'
            }`}>
              <AlertTriangle size={16} />
            </div>
            <h3 id="confirm-dialog-title" className="text-base font-semibold text-gray-900 dark:text-slate-100 truncate">
              {title}
            </h3>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            aria-label="Close confirmation dialog"
            className="w-9 h-9 flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-200 hover:bg-slate-800/70 transition-colors cursor-pointer disabled:opacity-50"
          >
            <X size={17} />
          </button>
        </div>

        <div className="px-4 py-4 sm:px-6 sm:py-5 space-y-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-5">
          <p id="confirm-dialog-message" className="text-sm text-gray-700 dark:text-slate-300 leading-relaxed">
            {message}
          </p>

          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button
              ref={cancelBtnRef}
              type="button"
              disabled={loading}
              onClick={onClose}
              className="px-4 py-2.5 min-h-[40px] rounded-xl text-sm font-medium text-gray-700 dark:text-slate-300 bg-gray-100 dark:bg-slate-800/80 hover:bg-gray-200 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
            >
              {cancelLabel}
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={onConfirm}
              className={`px-5 py-2.5 min-h-[40px] rounded-xl text-sm font-bold text-white transition-colors shadow-md cursor-pointer disabled:opacity-50 ${
                destructive
                  ? 'bg-red-600 hover:bg-red-500 shadow-red-950/30'
                  : 'bg-[#178274] hover:bg-[#136c60] shadow-teal-950/30'
              }`}
            >
              {loading ? 'Working...' : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
