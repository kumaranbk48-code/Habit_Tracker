import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';

// ── Shared Modal-Open State (Tracks active modals across the app) ─────────────
let openModalCount = 0;
const modalListeners = new Set();

function notifyModalListeners() {
  modalListeners.forEach((fn) => fn());
}

export function subscribeModalOpen(callback) {
  modalListeners.add(callback);
  return () => modalListeners.delete(callback);
}

export function getIsAnyModalOpen() {
  return openModalCount > 0;
}

export default function Modal({
  open,
  isOpen,
  onClose,
  title,
  children,
  footer = null,
  maxWidth = 'max-w-md',
}) {
  const isModalOpen = Boolean(open ?? isOpen);

  // Track open modal count for banner suppression
  useEffect(() => {
    if (!isModalOpen) return;
    openModalCount++;
    notifyModalListeners();
    return () => {
      openModalCount = Math.max(0, openModalCount - 1);
      notifyModalListeners();
    };
  }, [isModalOpen]);

  // Close on Escape key
  useEffect(() => {
    if (!isModalOpen) return;
    const handler = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isModalOpen, onClose]);

  // Lock body scroll when modal is open
  useEffect(() => {
    if (isModalOpen) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => { document.body.style.overflow = prev; };
    }
  }, [isModalOpen]);

  return createPortal(
    <AnimatePresence>
      {isModalOpen && (
        <motion.div
          key="modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/60 backdrop-blur-md"
          onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
        >
          <motion.div
            key="modal-dialog"
            initial={{ opacity: 0, scale: 0.96, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 20 }}
            transition={{ type: 'spring', stiffness: 420, damping: 28 }}
            className={`bg-white dark:bg-[#1a2129] rounded-t-3xl sm:rounded-2xl shadow-2xl w-full ${maxWidth} min-w-0 max-h-[92dvh] sm:max-h-[88dvh] flex flex-col border border-[#e2e8ec] dark:border-[#2a343d] overflow-hidden`}
          >
            {/* Header — sticky */}
            <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-6 sm:py-4 border-b border-[#e2e8ec] dark:border-[#2a343d] bg-white dark:bg-[#1a2129] rounded-t-3xl sm:rounded-t-2xl flex-shrink-0">
              <h3 className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate min-w-0">{title}</h3>
              <motion.button
                whileHover={{ scale: 1.08 }}
                whileTap={{ scale: 0.92 }}
                onClick={onClose}
                aria-label="Close modal"
                className="w-10 h-10 -mr-1.5 flex items-center justify-center rounded-xl text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-[#f1f3f5] dark:hover:bg-[#2a343d] transition-colors flex-shrink-0 cursor-pointer"
              >
                <X size={18} />
              </motion.button>
            </div>
            {/* Body — scrollable */}
            <div className={`px-4 py-4 sm:px-6 sm:py-5 bg-white dark:bg-[#1a2129] text-gray-800 dark:text-gray-200 overflow-y-auto overflow-x-hidden flex-1 min-w-0 ${footer ? '' : 'pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-5 rounded-b-2xl'}`}>
              {children}
            </div>
            {footer && (
              <div className="px-4 py-3 sm:px-6 sm:py-4 border-t border-[#e2e8ec] dark:border-[#2a343d] bg-white dark:bg-[#1a2129] flex-shrink-0 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-4 rounded-b-2xl">
                {footer}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}
