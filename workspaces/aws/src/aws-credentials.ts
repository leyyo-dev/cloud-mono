import {
  Alias,
  callDeadline,
  DeveloperError,
  Field,
  logger,
  Sealed,
  Secret,
  ServiceUnavailableError,
  timeLimits,
} from '@leyyo/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import type * as credentialProviders from '@aws-sdk/credential-providers';
import type { RequestSigner } from '@leyyo/http';
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types';
import type {
  AwsCredentials,
  AwsCredentialsBase,
  AwsCredentialsFieldsClass,
  AwsCredentialsOptions,
  AwsSignerOptions,
} from './types.ts';
import { FQN } from './leyyo/namespace.ts';

/** The module of the AWS SDK's credential providers, loaded on the first read. */
type CredentialProviders = typeof credentialProviders;

/** Credentials are read again this long before they expire (5 minutes), as the SDK does. */
const REFRESH_MARGIN_MS = 300_000;

/**
 * How long one read of credentials may take (30 seconds). The SDK sets no limit for STS, and the
 * calls share a read, so one that never ends would hold every call of the provider.
 */
const READ_TIMEOUT_MS = 30_000;

/** How long a call waits for an early read while the current one is still valid (2 seconds). */
const EARLY_WAIT_MS = 2000;

/** The part of a call's own time limit that wait may take. */
const EARLY_WAIT_PART = 4;

/** After an early read failed, how long the current one is used before the next try (30 seconds). */
const EARLY_RETRY_MS = 30_000;

/** The time limit of the signed call that reads the credentials. */
const callLimit = new AsyncLocalStorage<number>();

const log = logger.named(FQN.of('AwsCredentials'));

class AwsCredentialsImpl implements AwsCredentials {
  fieldsOf<B extends AwsCredentialsBase>(base: B): AwsCredentialsFieldsClass<B> {
    abstract class AwsCredentialsFieldsOf extends base {
      @Field('leyyo.core.PlainText | undefined')
      @Alias('AWS_REGION')
      @Sealed()
      region: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Secret()
      @Sealed()
      accessKeyId: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Secret()
      @Sealed()
      secretAccessKey: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Secret()
      @Sealed()
      sessionToken: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      profile: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      roleArn: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      roleSessionName: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      externalId: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      webIdentityTokenFile: string | undefined;
    }
    return AwsCredentialsFieldsOf;
  }

  hasSource(options: AwsCredentialsOptions): boolean {
    return [
      options.accessKeyId,
      options.secretAccessKey,
      options.sessionToken,
      options.profile,
      options.roleArn,
      options.webIdentityTokenFile,
    ].some((i) => i !== undefined);
  }

  providerOf(options: AwsCredentialsOptions): AwsCredentialIdentityProvider {
    this._check(options);
    const { region, accessKeyId, secretAccessKey, sessionToken, profile, roleArn } = options;
    const clientConfig = region === undefined ? {} : { clientConfig: { region } };
    if (options.webIdentityTokenFile !== undefined && roleArn !== undefined) {
      const webIdentityTokenFile = options.webIdentityTokenFile;
      return this._cached((m) =>
        m.fromTokenFile({
          webIdentityTokenFile,
          roleArn,
          ...(options.roleSessionName === undefined
            ? {}
            : { roleSessionName: options.roleSessionName }),
          ...clientConfig,
        }),
      );
    }
    let base: ((m: CredentialProviders) => AwsCredentialIdentityProvider) | undefined;
    if (accessKeyId !== undefined && secretAccessKey !== undefined) {
      const keys: AwsCredentialIdentity = {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken === undefined ? {} : { sessionToken }),
      };
      if (roleArn === undefined) {
        return () => Promise.resolve(keys);
      }
      base = () => () => Promise.resolve(keys);
    } else {
      base = (m) => m.fromNodeProviderChain(profile === undefined ? {} : { profile });
    }
    if (roleArn === undefined) {
      return this._cached(base);
    }
    const master = base;
    return this._cached((m) =>
      m.fromTemporaryCredentials({
        params: {
          RoleArn: roleArn,
          ...(options.roleSessionName === undefined
            ? {}
            : { RoleSessionName: options.roleSessionName }),
          ...(options.externalId === undefined ? {} : { ExternalId: options.externalId }),
        },
        masterCredentials: master(m),
        ...clientConfig,
      }),
    );
  }

  sdkProviderOf(options: AwsCredentialsOptions): AwsCredentialIdentityProvider | undefined {
    if (!this.hasSource(options)) {
      // The options of a role without a source still fail, never silently ignored.
      this._check(options);
      return undefined;
    }
    return this.providerOf(options);
  }

  signerOf(options: AwsSignerOptions): RequestSigner {
    const missing = (['region', 'service'] as const).filter((i) => !options[i]);
    if (missing.length > 0) {
      throw new DeveloperError(
        'leyyo.cloud.aws.invalid-signer',
        'An AWS signer needs its region and service',
        {
          missing,
          hint: 'SigV4 puts the region and the signing name of the service into every signature.',
          fix: 'Give the region of the endpoint and the signing name of the service (e.g. neptune-db).',
        },
      );
    }
    const { credentials, region, service, shouldSendContentSha256 } = options;
    return async (request) => {
      // An `@leyyo/http` before the field gives no limit.
      const { timeoutMs } = request as { readonly timeoutMs?: number };
      const identity = await (timeoutMs === undefined
        ? credentials()
        : callLimit.run(timeoutMs, credentials));
      const { awsSigV4Signer } = await import('@leyyo/http-signers');
      const signer = awsSigV4Signer({
        accessKeyId: identity.accessKeyId,
        secretAccessKey: identity.secretAccessKey,
        ...(identity.sessionToken ? { sessionToken: identity.sessionToken } : {}),
        region,
        service,
        ...(shouldSendContentSha256 === undefined ? {} : { shouldSendContentSha256 }),
      });
      return signer(request);
    };
  }

  /**
   * Checks that the options name one source of credentials at most, completely.
   * @throws {DeveloperError} as `providerOf`.
   */
  private _check(options: AwsCredentialsOptions): void {
    const { accessKeyId, secretAccessKey, sessionToken, profile, roleArn } = options;
    const hasKeys = accessKeyId !== undefined || secretAccessKey !== undefined;
    if (
      (accessKeyId === undefined) !== (secretAccessKey === undefined) ||
      (sessionToken !== undefined && !hasKeys)
    ) {
      throw new DeveloperError(
        'leyyo.cloud.aws.partial-credentials',
        'AWS keys need both accessKeyId and secretAccessKey',
        {
          hint: 'An AWS access key is a pair: the id names the key and the secret signs the requests; a session token belongs to such a pair.',
          fix: 'Set both <PREFIX>_ACCESS_KEY_ID and <PREFIX>_SECRET_ACCESS_KEY (and <PREFIX>_SESSION_TOKEN for temporary keys), or none of them to use a profile, a role or the default AWS credential chain.',
        },
      );
    }
    const sources = [
      hasKeys ? 'keys' : undefined,
      profile === undefined ? undefined : 'profile',
      options.webIdentityTokenFile === undefined ? undefined : 'webIdentityTokenFile',
    ].filter((i) => i !== undefined);
    if (
      sources.length > 1 ||
      (options.webIdentityTokenFile !== undefined && options.externalId !== undefined)
    ) {
      throw new DeveloperError(
        'leyyo.cloud.aws.conflicting-credentials',
        'AWS credentials name more than one source',
        {
          sources,
          hint: 'The base credentials come from one place: the keys, a profile or a web identity token file; AssumeRoleWithWebIdentity takes no external id.',
          fix: 'Keep one of <PREFIX>_ACCESS_KEY_ID, <PREFIX>_PROFILE and <PREFIX>_WEB_IDENTITY_TOKEN_FILE; use <PREFIX>_ROLE_ARN to assume a role with it.',
        },
      );
    }
    const needsRole = (['webIdentityTokenFile', 'roleSessionName', 'externalId'] as const).filter(
      (i) => options[i] !== undefined,
    );
    if (roleArn === undefined && needsRole.length > 0) {
      throw new DeveloperError('leyyo.cloud.aws.missing-role', 'AWS credentials need a role', {
        options: needsRole,
        hint: 'A web identity token, a role session name and an external id are only used to assume a role.',
        fix: 'Set <PREFIX>_ROLE_ARN, or remove the options of the role.',
      });
    }
  }

  /**
   * A provider that loads the SDK's providers on its first call, keeps the credentials until
   * `REFRESH_MARGIN_MS` before they expire, and shares one read between the calls waiting for it.
   * When that early read fails or is slow, the current credentials are given until they expire.
   */
  private _cached(
    make: (m: CredentialProviders) => AwsCredentialIdentityProvider,
  ): AwsCredentialIdentityProvider {
    let source: AwsCredentialIdentityProvider | undefined;
    let current: AwsCredentialIdentity | undefined;
    let pending: Promise<AwsCredentialIdentity> | undefined;
    let retryAt = 0;
    const read = async (): Promise<AwsCredentialIdentity> => {
      source ??= make(await import('@aws-sdk/credential-providers'));
      // Kept also when it comes after its time: the next call finds it.
      current = await source();
      return current;
    };
    return async () => {
      const kept = current;
      if (
        kept !== undefined &&
        (!this._isStale(kept) || (this._isValid(kept) && Date.now() < retryAt))
      ) {
        return kept;
      }
      const reading = (pending ??= this._within(read()).finally(() => {
        pending = undefined;
      }));
      if (kept === undefined || !this._isValid(kept)) {
        return reading;
      }
      const failure = await this._failureOf(reading, callLimit.getStore());
      if (failure === undefined || !this._isValid(kept)) {
        return reading;
      }
      if (Date.now() >= retryAt) {
        retryAt = Date.now() + EARLY_RETRY_MS;
        log.warn('AWS credentials were not renewed; the current ones are used', failure, {
          expiresAt: kept.expiration?.toISOString(),
        });
      }
      return kept;
    };
  }

  /**
   * The read, for at most `READ_TIMEOUT_MS`; the next call then starts a new one.
   * @throws {ServiceUnavailableError} `op: 'credentials-timeout'` when it took longer.
   */
  private async _within<T>(reading: Promise<T>): Promise<T> {
    if (await timeLimits.outlasts(reading, READ_TIMEOUT_MS)) {
      throw new ServiceUnavailableError({
        provider: 'aws',
        op: 'credentials-timeout',
        timeoutMs: READ_TIMEOUT_MS,
      });
    }
    return reading;
  }

  /**
   * Why an early read gave nothing in time; `undefined` when it did: `EARLY_WAIT_MS`, at most a
   * quarter of `limitMs` (the call's own time limit) and of the time left of the incoming call.
   */
  private async _failureOf(reading: Promise<unknown>, limitMs = Infinity): Promise<unknown> {
    const leftMs = Math.min(limitMs, callDeadline.remainingMs ?? Infinity);
    const timeoutMs = Math.max(1, Math.min(EARLY_WAIT_MS, Math.floor(leftMs / EARLY_WAIT_PART)));
    if (await timeLimits.outlasts(reading, timeoutMs)) {
      return new ServiceUnavailableError({
        provider: 'aws',
        op: 'credentials-timeout',
        timeoutMs,
      });
    }
    try {
      await reading;
      return undefined;
    } catch (e) {
      return e;
    }
  }

  /** Whether credentials have not expired. */
  private _isValid(identity: AwsCredentialIdentity): boolean {
    return identity.expiration === undefined || identity.expiration.getTime() > Date.now();
  }

  /** Whether credentials expire within `REFRESH_MARGIN_MS`; credentials without an expiry never do. */
  private _isStale(identity: AwsCredentialIdentity): boolean {
    return (
      identity.expiration !== undefined &&
      identity.expiration.getTime() - Date.now() < REFRESH_MARGIN_MS
    );
  }
}

/** The AWS credentials of every Leyyo AWS driver. */
export const awsCredentials: AwsCredentials = new AwsCredentialsImpl();
