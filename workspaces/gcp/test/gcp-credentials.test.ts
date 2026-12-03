import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, envSource, Field, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import type { GoogleAuth } from 'google-auth-library';
import { gcpCredentials } from '@leyyo/cloud-gcp';

/** What the mocked classes of google-auth-library were built with. */
const built: { name: string; options: Record<string, unknown> }[] = [];

/** Whether the mocked google-auth-library was loaded (its factory runs on the first import). */
const library = vi.hoisted(() => ({ isLoaded: false }));

vi.mock('google-auth-library', () => {
  library.isLoaded = true;
  return {
    GoogleAuth: class {
      readonly options: Record<string, unknown>;
      constructor(options: Record<string, unknown>) {
        this.options = options;
        built.push({ name: 'GoogleAuth', options });
      }
      getClient(): Promise<string> {
        return Promise.resolve('source-client');
      }
    },
    Impersonated: class {
      readonly options: Record<string, unknown>;
      constructor(options: Record<string, unknown>) {
        this.options = options;
        built.push({ name: 'Impersonated', options });
      }
    },
  };
});

/** Whether importing the package (the static import above) loaded google-auth-library. */
const isLoadedAtImport = library.isLoaded;

class Base {
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
}

@Config('leyyo.cloud.gcp.test.FirstConfig', { prefix: 'FIRST_GCP', onDemand: true })
class FirstConfig extends gcpCredentials.fieldsOf(Base) {}

const KEY = JSON.stringify({
  type: 'service_account',
  client_email: 'sa@p.iam.gserviceaccount.com',
});

afterEach(() => {
  built.length = 0;
  config.$testReset();
  transportPolicy.$testReset();
  vi.unstubAllEnvs();
});

describe('fieldsOf', () => {
  test('[cloud-t42] adds the fields under the prefix of the config, the project also from GOOGLE_CLOUD_PROJECT', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'velo');
    vi.stubEnv('FIRST_GCP_CREDENTIALS_JSON', KEY);
    vi.stubEnv('FIRST_GCP_IMPERSONATE_SERVICE_ACCOUNT', 'reports@velo.iam.gserviceaccount.com');
    vi.stubEnv('FIRST_GCP_TIMEOUT_MS', '5');
    config.load({ sources: [envSource()] });
    testMatch.like(config.get(FirstConfig), {
      projectId: 'velo',
      credentialsJson: KEY,
      impersonateServiceAccount: 'reports@velo.iam.gserviceaccount.com',
      timeoutMs: 5,
    });
    assert.equal(process.env['FIRST_GCP_CREDENTIALS_JSON'], undefined);
  });
});

describe('authOf', () => {
  test('[cloud-t43] ADC without a source, with the project and the cloud-platform scope', async () => {
    await gcpCredentials.authOf({ projectId: 'velo' });
    assert.deepEqual(built, [
      {
        name: 'GoogleAuth',
        options: { projectId: 'velo', scopes: ['https://www.googleapis.com/auth/cloud-platform'] },
      },
    ]);
    assert.equal(gcpCredentials.hasSource({ projectId: 'velo' }), false);
  });

  test('[cloud-t62] importing the package loads no google-auth-library; the first authOf does', async () => {
    // A driver that opens on first use (dsr.3.8) imports this package at start.
    assert.equal(isLoadedAtImport, false);
    await gcpCredentials.authOf({});
    assert.equal(library.isLoaded, true);
  });

  test('[cloud-t44] the credentials of the JSON, with the scopes of the options', async () => {
    await gcpCredentials.authOf({ credentialsJson: KEY, scopes: ['scope-a'] });
    assert.deepEqual(built, [
      {
        name: 'GoogleAuth',
        options: { credentials: JSON.parse(KEY) as unknown, scopes: ['scope-a'] },
      },
    ]);
  });

  test('[cloud-t45] acts as the service account, with the base credentials as the source', async () => {
    const auth = await gcpCredentials.authOf({
      projectId: 'velo',
      impersonateServiceAccount: 'reports@velo.iam.gserviceaccount.com',
    });
    assert.deepEqual(
      built.map((i) => i.name),
      ['GoogleAuth', 'Impersonated', 'GoogleAuth'],
    );
    assert.deepEqual(built[1]?.options, {
      sourceClient: 'source-client',
      targetPrincipal: 'reports@velo.iam.gserviceaccount.com',
      targetScopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
    assert.equal(
      (auth as unknown as { options: Record<string, unknown> }).options['projectId'],
      'velo',
    );
  });

  test('[cloud-t46] refuses a JSON that is not an object, without showing it', async () => {
    for (const credentialsJson of ['{"private_key": "x"', '[]', 'null']) {
      const error = await testTool.rejectionOf(gcpCredentials.authOf({ credentialsJson }));
      assert.equal((error as { code?: string }).code, 'leyyo.cloud.gcp.invalid-credentials');
      assert.equal(JSON.stringify(error).includes('private_key'), false);
    }
  });
});

describe('bearerOf', () => {
  test('[cloud-t47] gives the access token of the auth, and refuses none', async () => {
    let token: string | null = 'ya29.token';
    const auth = { getAccessToken: () => Promise.resolve(token) } as unknown as GoogleAuth;
    const bearer = gcpCredentials.bearerOf(auth);
    assert.equal(await bearer(), 'ya29.token');
    token = null;
    assert.equal(await testTool.rejectionCodeOf(bearer()), 'leyyo.cloud.gcp.no-token');
  });
});

describe('subject', () => {
  test('[cloud-t48] acts for the user with the key of the service account', async () => {
    await gcpCredentials.authOf({
      credentialsJson: KEY,
      subject: 'orders@velo.example',
      scopes: ['https://www.googleapis.com/auth/gmail.send'],
    });
    assert.deepEqual(built, [
      {
        name: 'GoogleAuth',
        options: {
          credentials: JSON.parse(KEY) as unknown,
          clientOptions: { subject: 'orders@velo.example' },
          scopes: ['https://www.googleapis.com/auth/gmail.send'],
        },
      },
    ]);
  });

  test('[cloud-t49] refuses a subject with an impersonated service account', async () => {
    const code = await testTool.rejectionCodeOf(
      gcpCredentials.authOf({
        subject: 'orders@velo.example',
        impersonateServiceAccount: 'reports@velo.iam.gserviceaccount.com',
      }),
    );
    assert.equal(code, 'leyyo.cloud.gcp.subject-with-impersonation');
    assert.equal(built.length, 0);
  });
});

describe('transport policy (common-1660)', () => {
  /** A key whose token address is `tokenUri`. */
  const keyOf = (tokenUri: string): string =>
    JSON.stringify({
      type: 'service_account',
      client_email: 'sa@p.iam.gserviceaccount.com',
      token_uri: tokenUri,
    });

  test('[cloud-t66] a plain token_uri off loopback is refused in production; https and loopback go', async () => {
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'production' })] });
    const error = await testTool.rejectionOf(
      gcpCredentials.authOf({ credentialsJson: keyOf('http://oauth2.velo.example/token') }),
    );
    assert.equal((error as { code?: unknown }).code, 'leyyo.core.transport.refused');
    await gcpCredentials.authOf({ credentialsJson: keyOf('https://oauth2.googleapis.com/token') });
    await gcpCredentials.authOf({ credentialsJson: keyOf('http://127.0.0.1:8080/token') });
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[cloud-t67] the trusted network of the deployment lets a plain token_url through, listed', async () => {
    config.load({
      sources: [
        testTool.source({
          DEPLOY_ENV: 'production',
          TRANSPORT_TRUSTED_HOSTS: '*.svc',
          TRANSPORT_TRUSTED_REASON: 'mTLS by the mesh',
        }),
      ],
    });
    await gcpCredentials.authOf({
      credentialsJson: JSON.stringify({
        type: 'external_account',
        token_url: 'http://sts.auth.svc/token',
      }),
    });
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'gcp-auth', name: 'token-url', trustedHost: '*.svc', reason: 'mTLS by the mesh' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 1);
  });
});
