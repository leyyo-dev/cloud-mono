import type { RequestSigner } from '@leyyo/http';
import type { AwsCredentialIdentityProvider } from '@smithy/types';

/**
 * Where the credentials of an AWS driver come from. Every field is optional: without any, the
 * AWS SDK's default chain gives them (environment, shared config and SSO, web identity, container
 * and instance roles). At most one source of base credentials: the keys, a profile or a web
 * identity token file; `roleArn` then assumes a role with them.
 */
export interface AwsCredentialsOptions {
  /** The region, e.g. `eu-central-1`; the SDK's own lookup (`AWS_REGION`, the profile) when missing. */
  readonly region?: string | undefined;
  /** The access key id (`AKIA...`, `ASIA...`); with `secretAccessKey`. */
  readonly accessKeyId?: string | undefined;
  /** The secret of the access key; with `accessKeyId`. */
  readonly secretAccessKey?: string | undefined;
  /** The session token of temporary keys; only with the keys. */
  readonly sessionToken?: string | undefined;
  /** A profile of the shared config and credentials files (`~/.aws/config`), SSO included. */
  readonly profile?: string | undefined;
  /**
   * A role to assume: with the base credentials (the keys, the profile or the default chain)
   * through STS `AssumeRole`, or with `webIdentityTokenFile` through `AssumeRoleWithWebIdentity`.
   */
  readonly roleArn?: string | undefined;
  /** The session name of the assumed role (in CloudTrail); the SDK makes one when missing. */
  readonly roleSessionName?: string | undefined;
  /** The external id the role's trust policy asks for (`AssumeRole` only). */
  readonly externalId?: string | undefined;
  /**
   * The file of a web identity (OIDC) token, e.g. a projected service account token of
   * Kubernetes; with `roleArn`. The default chain already reads the pod's own IRSA variables
   * (`AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_ROLE_ARN`); this is for another role.
   */
  readonly webIdentityTokenFile?: string | undefined;
}

/** The fields `awsCredentials.fieldsOf(...)` adds to a config class, as the engine fills them. */
export interface AwsCredentialsFields {
  /** `<PREFIX>_REGION`, or `AWS_REGION`. */
  region: string | undefined;
  /** `<PREFIX>_ACCESS_KEY_ID`, a secret. */
  accessKeyId: string | undefined;
  /** `<PREFIX>_SECRET_ACCESS_KEY`, a secret. */
  secretAccessKey: string | undefined;
  /** `<PREFIX>_SESSION_TOKEN`, a secret. */
  sessionToken: string | undefined;
  /** `<PREFIX>_PROFILE`. */
  profile: string | undefined;
  /** `<PREFIX>_ROLE_ARN`. */
  roleArn: string | undefined;
  /** `<PREFIX>_ROLE_SESSION_NAME`. */
  roleSessionName: string | undefined;
  /** `<PREFIX>_EXTERNAL_ID`. */
  externalId: string | undefined;
  /** `<PREFIX>_WEB_IDENTITY_TOKEN_FILE`. */
  webIdentityTokenFile: string | undefined;
}

/**
 * A class the credential fields are added to: the base class of a driver's config.
 * TypeScript asks for `any[]` in the constructor of a mixin's base (TS2545).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a mixin's base constructor must take any[] (TS2545)
export type AwsCredentialsBase = abstract new (...args: any[]) => object;

/** The class `awsCredentials.fieldsOf(base)` gives: the base with the credential fields. */
export type AwsCredentialsFieldsClass<B extends AwsCredentialsBase> = B &
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a mixin's constructor must take any[] (TS2545)
  (abstract new (...args: any[]) => AwsCredentialsFields);

/** Options of `awsCredentials.signerOf`. */
export interface AwsSignerOptions {
  /** Gives the credentials; read once per request, so one signature never mixes two of them. */
  readonly credentials: AwsCredentialIdentityProvider;
  /** The region of the endpoint, e.g. `eu-central-1`. */
  readonly region: string;
  /** The signing name of the service, e.g. `neptune-db`, `ses`, `execute-api`. */
  readonly service: string;
  /** Sends and signs `x-amz-content-sha256`; `true` by default for `s3` (see `awsSigV4Signer`). */
  readonly shouldSendContentSha256?: boolean;
}

/**
 * The AWS credentials of every Leyyo AWS driver: the config fields, a provider of the AWS SDK
 * built from them, and a SigV4 signer of `@leyyo/http-signers` on that provider. It never
 * resolves credentials itself; the providers of `@aws-sdk/credential-providers` do.
 */
export interface AwsCredentials {
  /**
   * The base class with the credential fields (`AwsCredentialsFields`) as `@Field`s, read under
   * the prefix of the `@Config` that extends it:
   * `class QueueAwsConfig extends awsCredentials.fieldsOf(Object) { ... }` reads
   * `QUEUE_AWS_REGION` (or `AWS_REGION`), `QUEUE_AWS_ACCESS_KEY_ID`, `QUEUE_AWS_PROFILE`, ...
   * The keys and the session token are secrets; every field is sealed.
   */
  fieldsOf<B extends AwsCredentialsBase>(base: B): AwsCredentialsFieldsClass<B>;
  /**
   * Whether the options name a source of credentials (the keys, a profile, a role or a web
   * identity token file); without one the SDK's default chain is used.
   */
  hasSource(options: AwsCredentialsOptions): boolean;
  /**
   * A provider of the credentials the options name, the SDK's default chain without a source.
   * `@aws-sdk/credential-providers` is loaded on the first call of the provider; the
   * credentials are kept until five minutes before they expire, and one read is shared by the
   * calls that wait for it.
   * @throws {DeveloperError} `leyyo.cloud.aws.partial-credentials` with only one of the keys, or a
   * session token without them; `leyyo.cloud.aws.conflicting-credentials` with two sources of base
   * credentials, or an external id with a web identity; `leyyo.cloud.aws.missing-role` with a web
   * identity token file, a session name or an external id but no `roleArn`.
   */
  providerOf(options: AwsCredentialsOptions): AwsCredentialIdentityProvider;
  /**
   * The provider for an SDK client's `credentials`: `providerOf(options)` when the options name
   * a source, else `undefined`, so the client keeps its own default chain.
   * @throws {DeveloperError} as `providerOf`.
   */
  sdkProviderOf(options: AwsCredentialsOptions): AwsCredentialIdentityProvider | undefined;
  /**
   * A `signer` of `HttpClient` for AWS SigV4 on a provider: reads the credentials once per
   * request and signs with `awsSigV4Signer` of `@leyyo/http-signers`, loaded on the first request.
   * @throws {DeveloperError} `leyyo.cloud.aws.invalid-signer` without the region or the service.
   */
  signerOf(options: AwsSignerOptions): RequestSigner;
}
