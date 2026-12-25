import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  asl,
  callDeadline,
  Config,
  config,
  envSource,
  Field,
  ServiceUnavailableError,
  transportPolicy,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import type { AccessToken, TokenCredential } from '@azure/core-auth';
import { azureCredentials } from '@leyyo/cloud-azure';

/** What the mocked credentials of `@azure/identity` were built with. */
const built: { name: string; args: unknown[] }[] = [];
/** Whether the mocked `@azure/identity` was loaded (its factory runs on the first import). */
const identity = vi.hoisted(() => ({ isLoaded: false }));

vi.mock('@azure/identity', () => {
  identity.isLoaded = true;
  const credential = (name: string) =>
    class {
      constructor(...args: unknown[]) {
        built.push({ name, args });
      }
      getToken(): Promise<AccessToken> {
        return Promise.resolve({ token: name, expiresOnTimestamp: Date.now() + 3_600_000 });
      }
    };
  return {
    ClientSecretCredential: credential('ClientSecretCredential'),
    ClientCertificateCredential: credential('ClientCertificateCredential'),
    WorkloadIdentityCredential: credential('WorkloadIdentityCredential'),
    ManagedIdentityCredential: credential('ManagedIdentityCredential'),
    DefaultAzureCredential: credential('DefaultAzureCredential'),
  };
});

/** Whether importing the package (the static import above) loaded `@azure/identity`. */
const isLoadedAtImport = identity.isLoaded;

class Base {
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
}

@Config('leyyo.cloud.azure.test.FirstConfig', { prefix: 'FIRST_AZURE', onDemand: true })
class FirstConfig extends azureCredentials.fieldsOf(Base) {}

/** Builds the credential the options name and gives the name and arguments of its class. */
const builtOf = async (credential: TokenCredential): Promise<{ name: string; args: unknown[] }> => {
  await credential.getToken('scope/.default');
  return built.at(-1) ?? { name: '', args: [] };
};

afterEach(() => {
  built.length = 0;
  config.$testReset();
  transportPolicy.$testReset();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('fieldsOf', () => {
  test('[cloud-t28] adds the fields under the prefix of the config, the secrets as secrets', () => {
    vi.stubEnv('FIRST_AZURE_TENANT_ID', 'tenant');
    vi.stubEnv('FIRST_AZURE_CLIENT_ID', 'app');
    vi.stubEnv('FIRST_AZURE_CLIENT_SECRET', 'secret');
    vi.stubEnv('FIRST_AZURE_AUTHORITY_HOST', 'https://login.microsoftonline.us');
    vi.stubEnv('FIRST_AZURE_TIMEOUT_MS', '5');
    config.load({ sources: [envSource()] });
    testMatch.like(config.get(FirstConfig), {
      tenantId: 'tenant',
      clientId: 'app',
      clientSecret: 'secret',
      authorityHost: 'https://login.microsoftonline.us',
      timeoutMs: 5,
    });
    // A secret is removed from the environment after the load.
    assert.equal(process.env['FIRST_AZURE_CLIENT_SECRET'], undefined);
  });
});

describe('credentialOf', () => {
  test('[cloud-t29] builds nothing until the first token', () => {
    // Importing the package loads no @azure/identity either: a driver that opens on first use
    // (dsr.3.8) imports this package at start.
    assert.equal(isLoadedAtImport, false);
    azureCredentials.credentialOf({});
    assert.equal(built.length, 0);
  });

  test('[cloud-t30] a client secret, with the authority host', async () => {
    const { name, args } = await builtOf(
      azureCredentials.credentialOf({
        tenantId: 't',
        clientId: 'c',
        clientSecret: 's',
        authorityHost: 'https://login.microsoftonline.us',
      }),
    );
    assert.equal(name, 'ClientSecretCredential');
    assert.deepEqual(args, ['t', 'c', 's', { authorityHost: 'https://login.microsoftonline.us' }]);
  });

  test('[cloud-t71] an authority that is no cloud of Microsoft is not looked up at login.microsoftonline.com', async () => {
    const authorityHost = 'https://login.velo.example';
    const { args } = await builtOf(
      azureCredentials.credentialOf({
        tenantId: 't',
        clientId: 'c',
        clientSecret: 's',
        authorityHost,
      }),
    );
    assert.deepEqual(args[3], { authorityHost, disableInstanceDiscovery: true });
  });

  test('[cloud-t31] a client certificate with its password', async () => {
    const { name, args } = await builtOf(
      azureCredentials.credentialOf({
        tenantId: 't',
        clientId: 'c',
        clientCertificatePath: '/certs/app.pem',
        clientCertificatePassword: 'pw',
      }),
    );
    assert.equal(name, 'ClientCertificateCredential');
    assert.deepEqual(args, [
      't',
      'c',
      { certificatePath: '/certs/app.pem', certificatePassword: 'pw' },
      {},
    ]);
  });

  test('[cloud-t32] a federated token file is the workload identity', async () => {
    const { name, args } = await builtOf(
      azureCredentials.credentialOf({ clientId: 'c', federatedTokenFile: '/var/token' }),
    );
    assert.equal(name, 'WorkloadIdentityCredential');
    assert.deepEqual(args, [{ tokenFilePath: '/var/token', clientId: 'c' }]);
  });

  test('[cloud-t33] a user-assigned managed identity', async () => {
    const { name, args } = await builtOf(
      azureCredentials.credentialOf({ managedIdentityClientId: 'mi' }),
    );
    assert.equal(name, 'ManagedIdentityCredential');
    assert.deepEqual(args, [{ clientId: 'mi' }]);
  });

  test('[cloud-t34] the default chain without a source, with the tenant and the client id', async () => {
    const { name, args } = await builtOf(
      azureCredentials.credentialOf({ tenantId: 't', clientId: 'c' }),
    );
    assert.equal(name, 'DefaultAzureCredential');
    assert.deepEqual(args, [{ tenantId: 't', workloadIdentityClientId: 'c' }]);
    assert.equal(azureCredentials.hasSource({ tenantId: 't', clientId: 'c' }), false);
  });

  test('[cloud-t35] refuses two sources', () => {
    assert.equal(
      testTool.codeOf(() =>
        azureCredentials.credentialOf({
          tenantId: 't',
          clientId: 'c',
          clientSecret: 's',
          managedIdentityClientId: 'mi',
        }),
      ),
      'leyyo.cloud.azure.conflicting-credentials',
    );
  });

  test('[cloud-t36] refuses a secret or a certificate without the app, and a password without a certificate', () => {
    for (const options of [
      { clientSecret: 's', clientId: 'c' },
      { clientCertificatePath: '/c.pem', tenantId: 't' },
      { clientCertificatePassword: 'pw' },
    ]) {
      assert.equal(
        testTool.codeOf(() => azureCredentials.credentialOf(options)),
        'leyyo.cloud.azure.partial-credentials',
      );
    }
  });
});

describe('bearerOf', () => {
  test('[cloud-t37] keeps the token, shares one request, and asks again 5 minutes before it expires', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-22T10:00:00Z') });
    let calls = 0;
    const credential: TokenCredential = {
      getToken: (scopes) => {
        calls++;
        assert.deepEqual(scopes, ['https://graph.microsoft.com/.default']);
        return Promise.resolve({
          token: `t${String(calls)}`,
          expiresOnTimestamp: Date.now() + 3_600_000,
        });
      },
    };
    const bearer = azureCredentials.bearerOf(credential, 'https://graph.microsoft.com/.default');
    assert.deepEqual(await Promise.all([bearer(), bearer()]), ['t1', 't1']);
    vi.setSystemTime(new Date('2026-11-22T10:54:00Z'));
    assert.equal(await bearer(), 't1');
    vi.setSystemTime(new Date('2026-11-22T10:56:00Z'));
    assert.equal(await bearer(), 't2');
    assert.equal(calls, 2);
  });

  test('[cloud-t75] an early request that fails or hangs gives the current token until it expires', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-22T10:00:00Z') });
    const down = new ServiceUnavailableError({ provider: 'entra' });
    let calls = 0;
    let next = (): Promise<AccessToken | null> =>
      Promise.resolve({ token: 't1', expiresOnTimestamp: Date.now() + 3_600_000 });
    const credential: TokenCredential = {
      getToken: () => {
        calls++;
        return next();
      },
    };
    const bearer = azureCredentials.bearerOf(credential, ['scope/.default']);
    await bearer();
    vi.setSystemTime(new Date('2026-11-22T10:56:00Z'));
    next = () => Promise.reject(down);
    assert.equal(await bearer(), 't1');
    // Not asked again by every call.
    assert.equal(await bearer(), 't1');
    assert.equal(calls, 2);
    vi.setSystemTime(new Date('2026-11-22T10:57:00Z'));
    next = () => new Promise(() => undefined);
    const waiting = bearer();
    await vi.advanceTimersByTimeAsync(2000);
    assert.equal(await waiting, 't1');
    assert.equal(calls, 3);
    await vi.advanceTimersByTimeAsync(30_000);
    vi.setSystemTime(new Date('2026-11-22T11:00:01Z'));
    next = () => Promise.reject(down);
    await assert.rejects(bearer(), ServiceUnavailableError);
  });

  test('[cloud-t78] an early request holds a call for a quarter of its own time only; a refused token is not given again', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-22T10:00:00Z') });
    let calls = 0;
    let next = (): Promise<AccessToken | null> =>
      Promise.resolve({ token: `t${String(calls)}`, expiresOnTimestamp: Date.now() + 3_600_000 });
    const give = next;
    const credential: TokenCredential = {
      getToken: () => {
        calls++;
        return next();
      },
    };
    const bearer = azureCredentials.bearerOf(credential, ['scope/.default']);
    await bearer();
    vi.setSystemTime(new Date('2026-11-22T10:56:00Z'));
    next = () => new Promise(() => undefined);
    let given: string | undefined;
    void bearer({ timeoutMs: 800 }).then((t) => (given = t));
    await vi.advanceTimersByTimeAsync(200);
    assert.equal(given, 't1');
    await vi.advanceTimersByTimeAsync(30_000);
    // The time left of the incoming call counts too.
    given = undefined;
    void asl.run('http', () => {
      callDeadline.set(400);
      return bearer().then((t) => (given = t));
    });
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(given, 't1');
    await vi.advanceTimersByTimeAsync(30_000);
    next = give;
    // Another token than the current one changes nothing.
    bearer.refuse?.('t0');
    vi.setSystemTime(new Date('2026-11-22T10:20:00Z'));
    assert.equal(await bearer(), 't1');
    bearer.refuse?.('t1');
    assert.equal(await bearer(), 't4');
  });

  test('[cloud-t79] a refused token is not found again in the cache of @azure/identity: its credential is built anew', async () => {
    const credential = azureCredentials.credentialOf({ managedIdentityClientId: 'id' });
    const bearer = azureCredentials.bearerOf(credential, 'scope/.default');
    const token = await bearer();
    assert.equal(built.length, 1);
    bearer.refuse?.(token);
    await bearer();
    assert.equal(built.length, 2);
  });

  test('[cloud-t69] a request that never ends fails its calls after 30 seconds, and the next call asks again', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const credential: TokenCredential = {
      getToken: () => {
        calls++;
        return calls === 1
          ? new Promise(() => undefined)
          : Promise.resolve({ token: 't2', expiresOnTimestamp: Date.now() + 3_600_000 });
      },
    };
    const bearer = azureCredentials.bearerOf(credential, ['scope/.default']);
    const failed = Promise.all([
      assert.rejects(bearer(), ServiceUnavailableError),
      assert.rejects(bearer(), ServiceUnavailableError),
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    assert.equal(await bearer(), 't2');
    assert.equal(calls, 2);
  });

  test('[cloud-t73] a credential that ends with its signal gives the same error', async () => {
    vi.useFakeTimers();
    const credential: TokenCredential = {
      getToken: (_scopes, options) =>
        new Promise((_resolve, reject) => {
          const signal = options?.abortSignal;
          signal?.addEventListener('abort', () => {
            reject(new Error('The operation was aborted.'));
          });
        }),
    };
    // The timer of `AbortSignal.timeout` is not a fake one.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const stop = new AbortController();
      setTimeout(() => {
        stop.abort();
      }, ms);
      return stop.signal;
    });
    const failed = assert.rejects(
      azureCredentials.bearerOf(credential, ['scope/.default'])(),
      ServiceUnavailableError,
    );
    await vi.advanceTimersByTimeAsync(32_000);
    await failed;
  });

  test('[cloud-t38] asks again once the refresh time of the token has come', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-22T10:00:00Z') });
    let calls = 0;
    const credential: TokenCredential = {
      getToken: () => {
        calls++;
        return Promise.resolve({
          token: `t${String(calls)}`,
          expiresOnTimestamp: Date.now() + 3_600_000,
          refreshAfterTimestamp: Date.now() + 600_000,
        });
      },
    };
    const bearer = azureCredentials.bearerOf(credential, ['scope/.default']);
    assert.equal(await bearer(), 't1');
    vi.setSystemTime(new Date('2026-11-22T10:11:00Z'));
    assert.equal(await bearer(), 't2');
  });

  test('[cloud-t39] refuses no scope, and a credential that gives no token', async () => {
    const credential: TokenCredential = { getToken: () => Promise.resolve(null) };
    assert.equal(
      testTool.codeOf(() => azureCredentials.bearerOf(credential, [])),
      'leyyo.cloud.azure.missing-scope',
    );
    assert.equal(
      await testTool.rejectionCodeOf(azureCredentials.bearerOf(credential, 'scope/.default')()),
      'leyyo.cloud.azure.no-token',
    );
  });
});

describe('transport policy (common-1660)', () => {
  const secret = { tenantId: 'tenant', clientId: 'client', clientSecret: 'secret' };

  test('[cloud-t64] a plain authorityHost off loopback is refused in production; https and loopback go', () => {
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' })] });
    assert.equal(
      testTool.codeOf(() =>
        azureCredentials.credentialOf({ ...secret, authorityHost: 'http://login.velo.example' }),
      ),
      'leyyo.core.transport.refused',
    );
    azureCredentials.credentialOf({ ...secret, authorityHost: 'https://login.velo.example' });
    azureCredentials.credentialOf({ ...secret, authorityHost: 'http://127.0.0.1:8080' });
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[cloud-t65] the trusted network of the deployment lets a plain authorityHost through, listed', () => {
    config.load({
      sources: [
        testTool.source({
          DEPLOY_ENV: 'production',
          TRANSPORT_TRUSTED_HOSTS: '*.svc',
          TRANSPORT_TRUSTED_REASON: 'mTLS by the mesh',
        }),
      ],
    });
    azureCredentials.credentialOf({ ...secret, authorityHost: 'http://login.identity.svc' });
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'azure-identity', trustedHost: '*.svc', reason: 'mTLS by the mesh' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 1);
  });
});
