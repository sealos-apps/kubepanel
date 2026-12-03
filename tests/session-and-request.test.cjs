const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { afterEach, beforeEach, test } = require('node:test');
const ts = require('typescript');
const { AxiosError, AxiosHeaders } = require('axios');
const sdkApp = require('@labring/sealos-desktop-sdk/app');

const srcRoot = path.resolve(__dirname, '..', 'src');
const originalResolveFilename = Module._resolveFilename;
const originalTsExtension = require.extensions['.ts'];

Module._resolveFilename = function (request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const base = path.join(srcRoot, request.slice(2));
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = (module, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  });
  module._compile(outputText, filename);
};

const { useSessionStore } = require('../src/store/session.ts');
const { getUserKubeConfig } = require('../src/utils/user.ts');
const { GET, request } = require('../src/services/request.ts');

Module._resolveFilename = originalResolveFilename;
if (originalTsExtension) require.extensions['.ts'] = originalTsExtension;
else delete require.extensions['.ts'];

const originalAdapter = request.defaults.adapter;
const originalSealosApp = sdkApp.sealosApp;
const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const originalNodeEnv = process.env.NODE_ENV;
const originalMockUser = process.env.NEXT_PUBLIC_MOCK_USER;

function restoreGlobalProp(name, descriptor) {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    delete globalThis[name];
  }
}

beforeEach(() => {
  useSessionStore.getState().clearSession();
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
  sdkApp.sealosApp = { getSession: async () => null };
  delete process.env.NEXT_PUBLIC_MOCK_USER;
  process.env.NODE_ENV = 'test';
});

afterEach(() => {
  request.defaults.adapter = originalAdapter;
  sdkApp.sealosApp = originalSealosApp;
  restoreGlobalProp('window', originalWindowDescriptor);
  restoreGlobalProp('localStorage', originalLocalStorageDescriptor);
  process.env.NODE_ENV = originalNodeEnv;
  if (originalMockUser === undefined) delete process.env.NEXT_PUBLIC_MOCK_USER;
  else process.env.NEXT_PUBLIC_MOCK_USER = originalMockUser;
});

test('getUserKubeConfig reads from in-memory session store and ignores localStorage', () => {
  let storageReads = 0;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem() {
        storageReads += 1;
        return JSON.stringify({ kubeconfig: 'stale-localstorage-kc' });
      }
    }
  });

  assert.equal(getUserKubeConfig(), '');
  assert.equal(useSessionStore.getState().isSessionReady, false);

  useSessionStore.getState().setSession({
    kubeconfig: 'in-memory-kc',
    token: 't1',
    user: { id: 'u1', name: 'alice', avatar: '' }
  });
  assert.equal(getUserKubeConfig(), 'in-memory-kc');
  assert.equal(useSessionStore.getState().isSessionReady, true);
  assert.equal(storageReads, 0);

  useSessionStore.getState().clearSession();
  assert.equal(getUserKubeConfig(), '');
  assert.equal(useSessionStore.getState().isSessionReady, false);

  process.env.NODE_ENV = 'development';
  process.env.NEXT_PUBLIC_MOCK_USER = 'dev-mock-kc';
  assert.equal(getUserKubeConfig(), 'dev-mock-kc');

  process.env.NODE_ENV = 'production';
  assert.equal(getUserKubeConfig(), '');
});

test('request refreshes session once on HTTP 401 and replays with fresh Authorization', async (t) => {
  useSessionStore.getState().setSession({
    kubeconfig: 'stale-kc',
    token: 't1',
    user: { id: 'u1', name: 'alice', avatar: '' }
  });

  const seenAuth = [];
  request.defaults.adapter = async (config) => {
    seenAuth.push(String(config.headers.get('Authorization') || ''));
    if (seenAuth.length === 1) {
      throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, undefined, {
        data: { code: 401, error: { errno: 10002, message: 'expired', reason: 'Unauthorized' } },
        status: 401,
        statusText: 'Unauthorized',
        headers: new AxiosHeaders(),
        config
      });
    }
    return {
      data: { code: 200, data: { items: ['pod-1'] } },
      status: 200,
      statusText: 'OK',
      headers: new AxiosHeaders(),
      config
    };
  };

  const getSessionMock = t.mock.method(sdkApp.sealosApp, 'getSession', async () => ({
    kubeconfig: 'fresh-kc',
    token: 't1',
    user: { id: 'u1', name: 'alice', avatar: '' }
  }));

  const res = await GET('/api/kubernetes/list', { kind: 'Pod' });
  assert.deepEqual(res, { code: 200, data: { items: ['pod-1'] } });
  assert.equal(getSessionMock.mock.callCount(), 1);
  assert.deepEqual(seenAuth, [encodeURIComponent('stale-kc'), encodeURIComponent('fresh-kc')]);
  assert.equal(useSessionStore.getState().session.kubeconfig, 'fresh-kc');
});

test('request deduplicates concurrent 401 refreshes into a single getSession call', async (t) => {
  useSessionStore.getState().setSession({
    kubeconfig: 'stale-concurrent-kc',
    token: 't1',
    user: { id: 'u1', name: 'alice', avatar: '' }
  });

  let releaseRefresh;
  const refreshGate = new Promise((resolve) => {
    releaseRefresh = resolve;
  });
  let getSessionCalls = 0;

  t.mock.method(sdkApp.sealosApp, 'getSession', async () => {
    getSessionCalls += 1;
    await refreshGate;
    return {
      kubeconfig: 'fresh-concurrent-kc',
      token: 't1',
      user: { id: 'u1', name: 'alice', avatar: '' }
    };
  });

  request.defaults.adapter = async (config) => {
    const auth = String(config.headers.get('Authorization') || '');
    if (auth === encodeURIComponent('stale-concurrent-kc')) {
      throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, undefined, {
        data: { code: 401 },
        status: 401,
        statusText: 'Unauthorized',
        headers: new AxiosHeaders(),
        config
      });
    }
    return {
      data: { code: 200, data: config.url },
      status: 200,
      statusText: 'OK',
      headers: new AxiosHeaders(),
      config
    };
  };

  const p1 = GET('/api/kubernetes/list', { kind: 'Pod' });
  const p2 = GET('/api/kubernetes/list', { kind: 'Deployment' });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(getSessionCalls, 1);

  releaseRefresh();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { code: 200, data: '/api/kubernetes/list' });
  assert.deepEqual(r2, { code: 200, data: '/api/kubernetes/list' });
  assert.equal(getSessionCalls, 1);
});

test('request never retries more than once or when getSession yields an unchanged kubeconfig', async (t) => {
  useSessionStore.getState().setSession({
    kubeconfig: 'stale-kc',
    token: 't1',
    user: { id: 'u1', name: 'alice', avatar: '' }
  });

  let adapterCalls = 0;
  request.defaults.adapter = async (config) => {
    adapterCalls += 1;
    throw new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, undefined, {
      data: { code: 401 },
      status: 401,
      statusText: 'Unauthorized',
      headers: new AxiosHeaders(),
      config
    });
  };

  const getSessionMock = t.mock.method(sdkApp.sealosApp, 'getSession', async () => ({
    kubeconfig: 'new-but-rejected-kc',
    token: 't1',
    user: { id: 'u1', name: 'alice', avatar: '' }
  }));

  await assert.rejects(GET('/api/kubernetes/list', { kind: 'Pod' }), (err) => err?.response?.status === 401);
  assert.equal(adapterCalls, 2);
  assert.equal(getSessionMock.mock.callCount(), 1);

  getSessionMock.mock.restore();
  adapterCalls = 0;
  useSessionStore.getState().setSession({
    kubeconfig: 'unchanged-kc',
    token: 't1',
    user: { id: 'u1', name: 'alice', avatar: '' }
  });
  const sameKcMock = t.mock.method(sdkApp.sealosApp, 'getSession', async () => ({
    kubeconfig: 'unchanged-kc',
    token: 't1',
    user: { id: 'u1', name: 'alice', avatar: '' }
  }));

  await assert.rejects(GET('/api/kubernetes/list', { kind: 'Pod' }), (err) => err?.response?.status === 401);
  assert.equal(adapterCalls, 1);
  assert.equal(sameKcMock.mock.callCount(), 1);
});
