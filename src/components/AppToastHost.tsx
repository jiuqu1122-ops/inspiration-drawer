import { useSyncExternalStore } from 'react';
import { AnimatePresence, motion } from 'framer-motion';

type AppToastSnapshot = {
  id: number;
  message: string;
  visible: boolean;
};

let toastSnapshot: AppToastSnapshot = { id: 0, message: '', visible: false };
let toastTimer: ReturnType<typeof setTimeout> | null = null;
const toastListeners = new Set<() => void>();

const emitToastChange = () => {
  toastListeners.forEach(listener => listener());
};

const subscribeToToast = (listener: () => void) => {
  toastListeners.add(listener);
  return () => toastListeners.delete(listener);
};

const getToastSnapshot = () => toastSnapshot;

export const showAppToast = (message: string) => {
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastSnapshot = {
    id: toastSnapshot.id + 1,
    message,
    visible: true,
  };
  emitToastChange();
  toastTimer = setTimeout(() => {
    toastTimer = null;
    toastSnapshot = { ...toastSnapshot, visible: false };
    emitToastChange();
  }, 2500);
};

export function AppToastHost() {
  const toast = useSyncExternalStore(subscribeToToast, getToastSnapshot, getToastSnapshot);

  return (
    <AnimatePresence>
      {toast.visible && (
        <motion.div
          key={toast.id}
          role="status"
          initial={{ opacity: 0, y: 5 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 5 }}
          transition={{ duration: 0.14 }}
          className="workbench-toast"
        >
          {toast.message}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
