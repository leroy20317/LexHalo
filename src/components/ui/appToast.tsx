import { Toast, ToastQueue, toast } from '@heroui/react';

export type TransientStatus = 'accent' | 'danger' | 'success' | 'warning';

export function transientStatusFor(message: string, fallback: TransientStatus): TransientStatus {
  if (/失败|无法|未授予|错误|冲突/.test(message)) return 'danger';
  return fallback;
}

export function createToastQueue() {
  return new ToastQueue();
}

export function dismissTransientToasts() {
  toast.clear();
}

export function publishTransientToast(
  currentId: string | null,
  message: string,
  fallback: TransientStatus,
  timeout = 4000,
): string {
  const variant = transientStatusFor(message, fallback);
  const options = { timeout, variant };
  if (currentId) return toast.update(currentId, message, options);
  return toast(message, options);
}

export function AppToastRegion({ queue }: { queue?: ToastQueue }) {
  return <Toast.Provider queue={queue} />;
}
