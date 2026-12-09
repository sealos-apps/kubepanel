import { useSessionStore } from '@/store/session';
import { isSuccessResponse } from '@/utils/types';
import { getUserKubeConfig } from '@/utils/user';
import { sealosApp } from '@labring/sealos-desktop-sdk/app';
import axios, {
  AxiosHeaders,
  AxiosRequestConfig,
  AxiosResponse,
  InternalAxiosRequestConfig
} from 'axios';
import { ErrnoCode, buildErrno } from './backend/error';

interface RetriableAxiosRequestConfig extends InternalAxiosRequestConfig {
  _retriedAfterAuthRefresh?: boolean;
}

const request = axios.create({
  baseURL: '/',
  withCredentials: true,
  timeout: 60000
});

let inFlightSessionRefresh: Promise<string | null> | null = null;

async function refreshSessionKubeconfig(): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  if (!inFlightSessionRefresh) {
    inFlightSessionRefresh = (async () => {
      try {
        const nextSession = await sealosApp?.getSession?.();
        if (nextSession?.kubeconfig) {
          useSessionStore.getState().setSession(nextSession);
          return nextSession.kubeconfig;
        }
        return null;
      } catch {
        return null;
      } finally {
        inFlightSessionRefresh = null;
      }
    })();
  }
  return inFlightSessionRefresh;
}

function readAuthorizationHeader(config?: RetriableAxiosRequestConfig): string {
  if (!config?.headers) return '';
  if (typeof (config.headers as AxiosHeaders).get === 'function') {
    const val = (config.headers as AxiosHeaders).get('Authorization');
    return typeof val === 'string' ? val : '';
  }
  const raw =
    (config.headers as Record<string, unknown>)['Authorization'] ??
    (config.headers as Record<string, unknown>)['authorization'];
  return typeof raw === 'string' ? raw : '';
}

async function retryAfterAuthRefresh<T>(
  config: RetriableAxiosRequestConfig | undefined,
  onFallback: () => Promise<T>
): Promise<T> {
  if (!config || config._retriedAfterAuthRefresh) {
    return onFallback();
  }
  const previousAuth = readAuthorizationHeader(config);
  const nextKubeconfig = await refreshSessionKubeconfig();
  if (!nextKubeconfig || (previousAuth && encodeURIComponent(nextKubeconfig) === previousAuth)) {
    return onFallback();
  }
  config._retriedAfterAuthRefresh = true;
  return request(config) as Promise<T>;
}

// request interceptor
request.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  // auto append service prefix
  if (config.url && !config.url?.startsWith('/api/')) {
    config.url = '' + config.url;
  }
  let _headers: AxiosHeaders = config.headers;

  //获取token，并将其添加至请求头中
  _headers['Authorization'] = encodeURIComponent(getUserKubeConfig());
  if (!config.headers || config.headers['Content-Type'] === '') {
    _headers['Content-Type'] = 'application/json';
  }

  config.headers = _headers;
  return config;
});

request.interceptors.response.use(
  async (response: AxiosResponse) => {
    const { status, data } = response;
    if (status === 401) {
      const config = response.config as RetriableAxiosRequestConfig | undefined;
      return retryAfterAuthRefresh(config, () =>
        Promise.reject(buildErrno('Unauthorized', ErrnoCode.UserUnauthorized))
      );
    }

    if (!isSuccessResponse(data))
      return Promise.reject(
        buildErrno('Response is not correct type', ErrnoCode.ServerInternalError)
      );

    return response.data;
  },
  async (error: any) => {
    if (error?.response?.status === 401) {
      const config = error.config as RetriableAxiosRequestConfig | undefined;
      return retryAfterAuthRefresh(config, () => Promise.reject(error));
    }
    return Promise.reject(error);
  }
);

export { request };

export function GET<T = any>(
  url: string,
  data?: { [key: string]: any },
  config?: AxiosRequestConfig
): Promise<T> {
  return request.get(url, {
    params: data,
    ...config
  });
}

export function POST<T = any>(
  url: string,
  data?: { [key: string]: any },
  config?: AxiosRequestConfig
): Promise<T> {
  return request.post(url, data, config);
}

export function DELETE<T = any>(
  url: string,
  data?: { [key: string]: any },
  config?: AxiosRequestConfig
): Promise<T> {
  return request.delete(url, {
    params: data,
    ...config
  });
}

export function PUT<T = any>(
  url: string,
  data?: { [key: string]: any },
  config?: AxiosRequestConfig
): Promise<T> {
  return request.put(url, data, config);
}
