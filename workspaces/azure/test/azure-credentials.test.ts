import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, envSource, Field, transportPolicy } from '@leyyo/core';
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
