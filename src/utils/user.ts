import { useSessionStore } from '@/store/session';

export const getUserKubeConfig = () => {
  const sessionKubeconfig = useSessionStore.getState().session?.kubeconfig ?? '';
  if (sessionKubeconfig) {
    return sessionKubeconfig;
  }

  return process.env.NODE_ENV === 'development' ? process.env.NEXT_PUBLIC_MOCK_USER || '' : '';
};
