import { create } from 'zustand';

export interface CloudQuotaDetails {
  code: 'QUOTA_EXCEEDED' | 'FILE_TOO_LARGE';
  detail?: string;
  actionUrl?: string;
  actionLabel?: string;
  used_bytes?: number;
  quota_bytes?: number;
  incoming_bytes?: number;
  max_file_bytes?: number;
  file_bytes?: number;
}

export interface CloudQuotaNotice {
  workspaceId?: string;
  error: CloudQuotaDetails;
}

export const useCloudQuotaNotice = create<{
  notice: CloudQuotaNotice | null;
  dismiss(): void;
}>((set) => ({ notice: null, dismiss: () => set({ notice: null }) }));

export function emitCloudQuotaNotice(error: CloudQuotaDetails, workspaceId?: string): void {
  const previous = useCloudQuotaNotice.getState().notice;
  useCloudQuotaNotice.setState({ notice: { error,
    workspaceId: workspaceId ?? (previous?.error === error ? previous.workspaceId : undefined) } });
}
