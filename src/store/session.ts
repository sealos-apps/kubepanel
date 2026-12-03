import type { SessionV1 } from '@labring/sealos-desktop-sdk';
import { create } from 'zustand';

type SessionState = {
  session: SessionV1 | null;
  isSessionReady: boolean;
  setSession: (session: SessionV1 | null) => void;
  setSessionReady: (ready: boolean) => void;
  clearSession: () => void;
};

export const useSessionStore = create<SessionState>()((set) => ({
  session: null,
  isSessionReady: false,
  setSession: (session) =>
    set({
      session,
      isSessionReady: Boolean(session?.kubeconfig)
    }),
  setSessionReady: (ready) => set({ isSessionReady: ready }),
  clearSession: () => set({ session: null, isSessionReady: false })
}));
