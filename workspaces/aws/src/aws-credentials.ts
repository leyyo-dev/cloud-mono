import { Alias, DeveloperError, Field, Sealed, Secret } from '@leyyo/core';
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

/** The module of the AWS SDK's credential providers, loaded on the first read. */
type CredentialProviders = typeof credentialProviders;

/** Credentials are read again this long before they expire (5 minutes), as the SDK does. */
const REFRESH_MARGIN_MS = 300_000;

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
      const identity = await credentials();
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
   */
  private _cached(
    make: (m: CredentialProviders) => AwsCredentialIdentityProvider,
  ): AwsCredentialIdentityProvider {
    let source: AwsCredentialIdentityProvider | undefined;
    let current: AwsCredentialIdentity | undefined;
    let pending: Promise<AwsCredentialIdentity> | undefined;
    const read = async (): Promise<AwsCredentialIdentity> => {
      source ??= make(await import('@aws-sdk/credential-providers'));
      return source();
    };
    return () => {
      if (current !== undefined && !this._isStale(current)) {
        return Promise.resolve(current);
      }
      pending ??= read()
        .then((identity) => {
          current = identity;
          return identity;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    };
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
