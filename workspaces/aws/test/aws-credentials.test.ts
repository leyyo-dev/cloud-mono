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
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { awsSigV4Signer } from '@leyyo/http-signers';
import type { AwsCredentialIdentity } from '@smithy/types';
import { awsCredentials } from '@leyyo/cloud-aws';

/** What the mocked providers of the AWS SDK were built with, and how often they were read. */
const calls: { name: string; init: unknown }[] = [];
let reads = 0;
/** The answer of a read, when it is not `nextIdentity` at once. */
let hung: Promise<AwsCredentialIdentity> | undefined;
let nextIdentity: AwsCredentialIdentity = { accessKeyId: 'AKCHAIN', secretAccessKey: 'chain' };
/** Whether the mocked `@aws-sdk/credential-providers` was loaded (its factory runs on the first import). */
const sdk = vi.hoisted(() => ({ isLoaded: false }));

vi.mock('@aws-sdk/credential-providers', () => {
  sdk.isLoaded = true;
  const provider = (name: string) => (init: unknown) => {
    calls.push({ name, init });
    return () => {
      reads++;
      return hung ?? Promise.resolve(nextIdentity);
    };
  };
  return {
    fromNodeProviderChain: provider('fromNodeProviderChain'),
    fromTemporaryCredentials: provider('fromTemporaryCredentials'),
    fromTokenFile: provider('fromTokenFile'),
  };
});

/** Whether importing the package (the static import above) loaded the SDK's providers. */
const isLoadedAtImport = sdk.isLoaded;

class Base {
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
}

@Config('leyyo.cloud.aws.test.FirstConfig', { prefix: 'FIRST_AWS', onDemand: true })
class FirstConfig extends awsCredentials.fieldsOf(Base) {
  @Field('leyyo.core.PlainText | undefined')
  endpoint: string | undefined;
}

@Config('leyyo.cloud.aws.test.SecondConfig', { prefix: 'SECOND_AWS', onDemand: true })
class SecondConfig extends awsCredentials.fieldsOf(Object) {}

afterEach(() => {
  calls.length = 0;
  reads = 0;
  hung = undefined;
  nextIdentity = { accessKeyId: 'AKCHAIN', secretAccessKey: 'chain' };
  config.$testReset();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('fieldsOf', () => {
  test('[cloud-t10] adds the fields under the prefix of each config, the region also from AWS_REGION', () => {
    vi.stubEnv('AWS_REGION', 'eu-west-1');
    vi.stubEnv('FIRST_AWS_ACCESS_KEY_ID', 'AKFIRST');
    vi.stubEnv('FIRST_AWS_SECRET_ACCESS_KEY', 'secret');
    vi.stubEnv('FIRST_AWS_ROLE_ARN', 'arn:aws:iam::1:role/first');
    vi.stubEnv('FIRST_AWS_TIMEOUT_MS', '5');
    vi.stubEnv('FIRST_AWS_ENDPOINT', 'http://localhost:4566');
    vi.stubEnv('SECOND_AWS_PROFILE', 'dev');
    vi.stubEnv('SECOND_AWS_WEB_IDENTITY_TOKEN_FILE', '/var/token');
    config.load({ sources: [envSource()] });
    testMatch.like(config.get(FirstConfig), {
      region: 'eu-west-1',
      accessKeyId: 'AKFIRST',
      secretAccessKey: 'secret',
      roleArn: 'arn:aws:iam::1:role/first',
      timeoutMs: 5,
      endpoint: 'http://localhost:4566',
    });
    testMatch.like(config.get(SecondConfig), {
      region: 'eu-west-1',
      profile: 'dev',
      webIdentityTokenFile: '/var/token',
    });
    assert.equal(config.get(SecondConfig).accessKeyId, undefined);
  });
});

describe('providerOf', () => {
  test('[cloud-t11] gives the keys as they are, without loading the SDK', async () => {
    const provider = awsCredentials.providerOf({
      accessKeyId: 'AK',
      secretAccessKey: 'secret',
      sessionToken: 'token',
    });
    testMatch.same(await provider(), {
      accessKeyId: 'AK',
      secretAccessKey: 'secret',
      sessionToken: 'token',
    });
    assert.equal(calls.length, 0);
  });

  test('[cloud-t12] uses the default chain without a source, with the profile when given', async () => {
    assert.deepEqual(await awsCredentials.providerOf({})(), nextIdentity);
    await awsCredentials.providerOf({ profile: 'dev' })();
    assert.deepEqual(calls, [
      { name: 'fromNodeProviderChain', init: {} },
      { name: 'fromNodeProviderChain', init: { profile: 'dev' } },
    ]);
  });

  test('[cloud-t61] importing the package loads no SDK; the first read of a provider does', async () => {
    // A driver that opens on first use (dsr.3.8) imports this package at start.
    assert.equal(isLoadedAtImport, false);
    await awsCredentials.providerOf({})();
    assert.equal(sdk.isLoaded, true);
  });

  test('[cloud-t13] assumes a role with the keys, the session name, the external id and the region', async () => {
    await awsCredentials.providerOf({
      region: 'eu-central-1',
      accessKeyId: 'AK',
      secretAccessKey: 'secret',
      roleArn: 'arn:aws:iam::1:role/r',
      roleSessionName: 'svc',
      externalId: 'ext',
    })();
    assert.equal(calls.length, 1);
    const { name, init } = calls[0] as { name: string; init: Record<string, unknown> };
    assert.equal(name, 'fromTemporaryCredentials');
    testMatch.like(init, {
      params: { RoleArn: 'arn:aws:iam::1:role/r', RoleSessionName: 'svc', ExternalId: 'ext' },
      clientConfig: { region: 'eu-central-1' },
    });
    const master = init['masterCredentials'] as () => Promise<AwsCredentialIdentity>;
    assert.deepEqual(await master(), { accessKeyId: 'AK', secretAccessKey: 'secret' });
  });

  test('[cloud-t14] assumes a role with a profile through the chain', async () => {
    await awsCredentials.providerOf({ profile: 'dev', roleArn: 'arn:aws:iam::1:role/r' })();
    assert.deepEqual(
      calls.map((i) => i.name),
      ['fromNodeProviderChain', 'fromTemporaryCredentials'],
    );
    assert.deepEqual(calls[0]?.init, { profile: 'dev' });
  });

  test('[cloud-t15] assumes a role with a web identity token file', async () => {
    await awsCredentials.providerOf({
      region: 'eu-west-1',
      webIdentityTokenFile: '/var/token',
      roleArn: 'arn:aws:iam::1:role/r',
      roleSessionName: 'pod',
    })();
    assert.deepEqual(calls, [
      {
        name: 'fromTokenFile',
        init: {
          webIdentityTokenFile: '/var/token',
          roleArn: 'arn:aws:iam::1:role/r',
          roleSessionName: 'pod',
          clientConfig: { region: 'eu-west-1' },
        },
      },
    ]);
  });

  test('[cloud-t16] keeps the credentials, shares one read, and reads again 5 minutes before they expire', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-22T10:00:00Z') });
    nextIdentity = {
      accessKeyId: 'ASIA1',
      secretAccessKey: 's1',
      expiration: new Date('2026-11-22T11:00:00Z'),
    };
    const provider = awsCredentials.providerOf({});
    const [first, second] = await Promise.all([provider(), provider()]);
    assert.equal(first, second);
    assert.equal(reads, 1);
    vi.setSystemTime(new Date('2026-11-22T10:54:00Z'));
    await provider();
    assert.equal(reads, 1);
    nextIdentity = { accessKeyId: 'ASIA2', secretAccessKey: 's2' };
    vi.setSystemTime(new Date('2026-11-22T10:56:00Z'));
    assert.equal((await provider()).accessKeyId, 'ASIA2');
    assert.equal(reads, 2);
    await provider();
    assert.equal(reads, 2);
  });

  test('[cloud-t74] an early read that fails or hangs gives the current credentials until they expire', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-22T10:00:00Z') });
    const down = new ServiceUnavailableError({ provider: 'sts' });
    nextIdentity = {
      accessKeyId: 'ASIA1',
      secretAccessKey: 's1',
      expiration: new Date('2026-11-22T11:00:00Z'),
    };
    const provider = awsCredentials.providerOf({});
    await provider();
    vi.setSystemTime(new Date('2026-11-22T10:56:00Z'));
    hung = Promise.reject(down);
    assert.equal((await provider()).accessKeyId, 'ASIA1');
    assert.equal(reads, 2);
    // Not asked again by every call.
    assert.equal((await provider()).accessKeyId, 'ASIA1');
    assert.equal(reads, 2);
    vi.setSystemTime(new Date('2026-11-22T10:57:00Z'));
    hung = new Promise(() => undefined);
    const waiting = provider();
    await vi.advanceTimersByTimeAsync(2000);
    assert.equal((await waiting).accessKeyId, 'ASIA1');
    assert.equal(reads, 3);
    await vi.advanceTimersByTimeAsync(30_000);
    vi.setSystemTime(new Date('2026-11-22T11:00:01Z'));
    hung = Promise.reject(down);
    await assert.rejects(provider(), ServiceUnavailableError);
  });

  test('[cloud-t80] an early read holds a signed call for a quarter of its own time only', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-22T10:00:00Z') });
    nextIdentity = {
      accessKeyId: 'ASIA1',
      secretAccessKey: 's1',
      expiration: new Date('2026-11-22T11:00:00Z'),
    };
    const provider = awsCredentials.providerOf({});
    await provider();
    const signer = awsCredentials.signerOf({
      credentials: () => provider(),
      region: 'eu-west-1',
      service: 'neptune-db',
    });
    const request = {
      method: 'GET',
      url: 'https://db.velo.example/',
      headers: {},
      isStreamBody: false,
      timeoutMs: 800,
    } as const;
    vi.setSystemTime(new Date('2026-11-22T10:56:00Z'));
    hung = new Promise(() => undefined);
    let isSigned = false;
    void Promise.resolve(signer(request)).then(() => (isSigned = true));
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => {
      assert.equal(isSigned, true);
    });
    assert.ok(Date.now() < Date.parse('2026-11-22T10:56:01.500Z'));
    // The time left of the incoming call counts too.
    await vi.advanceTimersByTimeAsync(31_000);
    let id: string | undefined;
    void asl.run('http', () => {
      callDeadline.set(400);
      return provider().then((i) => (id = i.accessKeyId));
    });
    await vi.advanceTimersByTimeAsync(100);
    assert.equal(id, 'ASIA1');
  });

  test('[cloud-t68] a read that never ends fails its calls after 30 seconds, and the next call reads again', async () => {
    vi.useFakeTimers();
    let answer: (identity: AwsCredentialIdentity) => void = () => undefined;
    hung = new Promise((resolve) => {
      answer = resolve;
    });
    const provider = awsCredentials.providerOf({});
    const failed = Promise.all([
      assert.rejects(provider(), ServiceUnavailableError),
      assert.rejects(provider(), ServiceUnavailableError),
    ]);
    await vi.waitFor(() => {
      assert.equal(reads, 1);
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    const late = answer;
    hung = undefined;
    nextIdentity = { ...nextIdentity, expiration: new Date(Date.now() + 1000) };
    await provider();
    assert.equal(reads, 2);
    // One that ends late is kept: the next call has it.
    late({ accessKeyId: 'AKLATE', secretAccessKey: 's' });
    await vi.advanceTimersByTimeAsync(0);
    assert.equal((await provider()).accessKeyId, 'AKLATE');
    assert.equal(reads, 2);
  });

  test('[cloud-t17] refuses partial keys and a session token without keys', () => {
    for (const options of [
      { accessKeyId: 'AK' },
      { secretAccessKey: 'secret' },
      { sessionToken: 'token' },
    ]) {
      assert.equal(
        testTool.codeOf(() => awsCredentials.providerOf(options)),
        'leyyo.cloud.aws.partial-credentials',
      );
    }
  });

  test('[cloud-t18] refuses two sources, and an external id with a web identity', () => {
    for (const options of [
      { accessKeyId: 'AK', secretAccessKey: 's', profile: 'dev' },
      { profile: 'dev', webIdentityTokenFile: '/t', roleArn: 'arn' },
      { webIdentityTokenFile: '/t', roleArn: 'arn', externalId: 'ext' },
    ]) {
      assert.equal(
        testTool.codeOf(() => awsCredentials.providerOf(options)),
        'leyyo.cloud.aws.conflicting-credentials',
      );
    }
  });

  test('[cloud-t19] refuses the options of a role without roleArn', () => {
    for (const options of [
      { webIdentityTokenFile: '/t' },
      { roleSessionName: 'svc' },
      { externalId: 'ext' },
    ]) {
      assert.equal(
        testTool.codeOf(() => awsCredentials.providerOf(options)),
        'leyyo.cloud.aws.missing-role',
      );
    }
  });
});

describe('sdkProviderOf and hasSource', () => {
  test('[cloud-t20] gives no provider without a source, so the client keeps its own chain', () => {
    assert.equal(awsCredentials.hasSource({ region: 'eu-west-1' }), false);
    assert.equal(awsCredentials.sdkProviderOf({ region: 'eu-west-1' }), undefined);
  });

  test('[cloud-t21] gives a provider with a source', async () => {
    assert.equal(awsCredentials.hasSource({ profile: 'dev' }), true);
    const provider = awsCredentials.sdkProviderOf({ accessKeyId: 'AK', secretAccessKey: 's' });
    assert.equal((await provider?.())?.accessKeyId, 'AK');
  });

  test('[cloud-t22] checks the options also without a source', () => {
    assert.equal(
      testTool.codeOf(() => awsCredentials.sdkProviderOf({ externalId: 'ext' })),
      'leyyo.cloud.aws.missing-role',
    );
  });
});

describe('signerOf', () => {
  const request = {
    method: 'POST' as const,
    url: 'https://db.cluster.eu-west-1.neptune.amazonaws.com:8182/openCypher',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new TextEncoder().encode('query=RETURN%201'),
    isStreamBody: false,
  };

  test('[cloud-t23] signs as awsSigV4Signer does with the credentials of the provider', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-22T10:00:00Z') });
    const keys = { accessKeyId: 'ASIAX', secretAccessKey: 'secret', sessionToken: 'token' };
    const signer = awsCredentials.signerOf({
      credentials: () => Promise.resolve(keys),
      region: 'eu-west-1',
      service: 'neptune-db',
    });
    const expected = await awsSigV4Signer({
      ...keys,
      region: 'eu-west-1',
      service: 'neptune-db',
    })(request);
    testMatch.same(await signer(request), expected);
    assert.equal((expected as Record<string, string>)['X-Amz-Security-Token'], 'token');
  });

  test('[cloud-t24] reads the provider once per request and sends no token without one', async () => {
    let count = 0;
    const signer = awsCredentials.signerOf({
      credentials: () => {
        count++;
        return Promise.resolve({ accessKeyId: 'AKIAX', secretAccessKey: 'secret' });
      },
      region: 'eu-west-1',
      service: 'neptune-db',
    });
    const headers = await signer(request);
    assert.equal(count, 1);
    assert.equal(Object.keys(headers).includes('X-Amz-Security-Token'), false);
    assert.match(headers['Authorization'] ?? '', /^AWS4-HMAC-SHA256 Credential=AKIAX\//);
  });

  test('[cloud-t25] refuses a signer without the region or the service', () => {
    assert.equal(
      testTool.codeOf(() =>
        awsCredentials.signerOf({
          credentials: () => Promise.resolve(nextIdentity),
          region: '',
          service: 'neptune-db',
        }),
      ),
      'leyyo.cloud.aws.invalid-signer',
    );
  });
});
