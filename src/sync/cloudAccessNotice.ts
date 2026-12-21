import { create } from 'zustand';

export interface CloudAccessNotice {
  status: 402 | 403 | 426 | 4402 | 4403 | 4426;
  detail?: string;
  actionUrl?: string;
  actionLabel?: string;
  workspaceId?: string;
}

export const useCloudAccessNotice = create<{
  notice: CloudAccessNotice | null;
  dismiss(): void;
}>((set) => ({ notice: null, dismiss: () => set({ notice: null }) }));

export function emitCloudAccessNotice(notice: CloudAccessNotice): void {
  useCloudAccessNotice.setState({ notice });
}

export function clearCloudAccessNotice(): void {
  useCloudAccessNotice.getState().dismiss();
}
