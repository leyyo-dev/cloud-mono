import type { GoogleAuth } from 'google-auth-library';

/**
 * Where the credentials of a Google Cloud driver come from. Every field is optional: without a
 * source, Application Default Credentials (`GOOGLE_APPLICATION_CREDENTIALS`, the gcloud user,
 * GKE workload identity, the metadata server). A key file is never an option of its own:
 * `GOOGLE_APPLICATION_CREDENTIALS` names it for ADC, or its content goes into `credentialsJson`.
 * The API key of a service (Gemini) is the driver's own option, not these.
 */
export interface GcpCredentialsOptions {
  /** The project; the one of the credentials (or `GOOGLE_CLOUD_PROJECT`) when missing. */
  readonly projectId?: string | undefined;
  /**
   * A credentials JSON: a service account key, or the external account configuration of
   * Workload Identity Federation (AWS, Azure, OIDC).
   */
  readonly credentialsJson?: string | undefined;
  /**
   * The email of a service account to act as, with the base credentials (the JSON or ADC), which
   * need `roles/iam.serviceAccountTokenCreator` on it.
   */
  readonly impersonateServiceAccount?: string | undefined;
  /** The OAuth scopes of the tokens; `https://www.googleapis.com/auth/cloud-platform` by default. */
  readonly scopes?: readonly string[] | undefined;
  /**
   * The Google Workspace user the service account acts for (domain-wide delegation), e.g. the
   * mailbox that sends with Gmail; given in code. It needs a service account key (`credentialsJson`
   * or the file of `GOOGLE_APPLICATION_CREDENTIALS`), whose client id is allowed the scopes in the
   * Admin console; never with `impersonateServiceAccount`.
   */
  readonly subject?: string | undefined;
}

/** The fields `gcpCredentials.fieldsOf(...)` adds to a config class, as the engine fills them. */
export interface GcpCredentialsFields {
  /** `<PREFIX>_PROJECT_ID`, or `GOOGLE_CLOUD_PROJECT`. */
  projectId: string | undefined;
  /** `<PREFIX>_CREDENTIALS_JSON`, a secret. */
  credentialsJson: string | undefined;
  /** `<PREFIX>_IMPERSONATE_SERVICE_ACCOUNT`. */
  impersonateServiceAccount: string | undefined;
}

/**
 * A class the credential fields are added to: the base class of a driver's config.
 * TypeScript asks for `any[]` in the constructor of a mixin's base (TS2545).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a mixin's base constructor must take any[] (TS2545)
export type GcpCredentialsBase = abstract new (...args: any[]) => object;

/** The class `gcpCredentials.fieldsOf(base)` gives: the base with the credential fields. */
export type GcpCredentialsFieldsClass<B extends GcpCredentialsBase> = B &
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a mixin's constructor must take any[] (TS2545)
  (abstract new (...args: any[]) => GcpCredentialsFields);

/** Gives the access token of a REST call; the shape of `tokenProvider` of `@leyyo/http`. */
export interface GcpBearerProvider {
  /** The token; `timeoutMs` is the time limit of the call it is for (`HttpClient` gives it). */
  (call?: { readonly timeoutMs?: number | undefined }): Promise<string>;
  /**
   * Tells that the called service refused `token` (401): the next call asks for a new one. Optional
   * in the type only, so a plain function is still a `GcpBearerProvider`; `bearerOf` always gives it.
   */
  refuse?(token: string): void;
}

/**
 * The credentials of every Leyyo Google Cloud driver: the config fields, a `GoogleAuth` of
 * `google-auth-library` built from them for the SDK clients (`authClient`), and an access token
 * for REST calls. It never gets tokens itself; `google-auth-library` does.
 */
export interface GcpCredentials {
  /**
   * The base class with the credential fields (`GcpCredentialsFields`) as `@Field`s, read under
   * the prefix of the `@Config` that extends it:
   * `class BucketGcsConfig extends gcpCredentials.fieldsOf(BucketCommonConfig) { ... }` reads
   * `BUCKET_GCS_PROJECT_ID` (or `GOOGLE_CLOUD_PROJECT`), `BUCKET_GCS_CREDENTIALS_JSON`, ... The
   * JSON is a secret; every field is sealed.
   */
  fieldsOf<B extends GcpCredentialsBase>(base: B): GcpCredentialsFieldsClass<B>;
  /** Whether the options name a source of credentials (a JSON or a service account to act as). */
  hasSource(options: GcpCredentialsOptions): boolean;
  /**
   * The `GoogleAuth` the options name, for the `authClient` of an SDK client: the JSON's
   * credentials or ADC, acting as `impersonateServiceAccount` when given. `google-auth-library`
   * is loaded on the first call; with impersonation the base credentials are found here (ADC may
   * ask the metadata server).
   * @throws {DeveloperError} `leyyo.cloud.gcp.invalid-credentials` when `credentialsJson` is not
   * a JSON object; `leyyo.cloud.gcp.subject-with-impersonation` with both `subject` and
   * `impersonateServiceAccount`.
   */
  authOf(options: GcpCredentialsOptions): Promise<GoogleAuth>;
  /**
   * The access token of REST calls, as `tokenProvider` of an `HttpClient`; `google-auth-library`
   * keeps and refreshes it.
   * @throws {DeveloperError} `leyyo.cloud.gcp.no-token` when the credentials give no token.
   */
  bearerOf(auth: GoogleAuth): GcpBearerProvider;
}
