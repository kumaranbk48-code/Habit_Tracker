import Modal from './Modal';
import { Bot, Sparkles } from 'lucide-react';

export default function AIPromptModal({ open, onClose }) {
  return (
    <Modal open={open} onClose={onClose} title="HabiZ AI Coach">
      <div className="space-y-4 py-1">
        {/* Coach Header banner */}
        <div className="flex items-start gap-3 p-4 bg-white/[0.03] border border-white/[0.08] rounded-2xl">
          <div className="w-10 h-10 rounded-xl bg-[#178274] flex items-center justify-center text-white shadow-md flex-shrink-0">
            <Bot size={22} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-bold text-white text-sm">HabiZ AI Coach</h3>
              <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-teal-500/15 text-teal-300 border border-teal-500/25 uppercase tracking-wider">
                Coming Soon
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1 leading-relaxed">
              Personalized habit coaching and smart insights are currently in development.
            </p>
          </div>
        </div>

        {/* Coming Soon Notice */}
        <div className="p-6 bg-[#14181c] border border-[#2a343d] rounded-2xl text-center space-y-2.5">
          <div className="w-11 h-11 rounded-2xl bg-teal-500/10 border border-teal-500/25 text-teal-300 flex items-center justify-center mx-auto">
            <Sparkles size={20} />
          </div>
          <h4 className="text-base font-bold text-white">Coming soon</h4>
          <p className="text-xs text-slate-400 max-w-sm mx-auto leading-relaxed">
            AI Coach is not available yet. Once ready, you will be able to get real, personalized guidance based on your habit history.
          </p>
        </div>

        <div className="flex justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-[#178274] hover:bg-[#136c60] transition-colors cursor-pointer"
          >
            Got it
          </button>
        </div>
      </div>
    </Modal>
  );
}
