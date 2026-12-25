import type { TokenCredential } from '@azure/core-auth';

/**
 * Where the Entra ID (Azure AD) credentials of an Azure driver come from. Every field is optional:
 * without a source the `DefaultAzureCredential` chain gives them (environment, workload identity,
 * managed identity, then the developer tools: Azure CLI, Azure Developer CLI, PowerShell). At most
 * one source: a client secret, a client certificate, a federated token file (workload identity)
 * or a user-assigned managed identity. The keys of a service (an account key, a connection
 * string, a SAS) are the driver's own options, not these.
 */
export interface AzureCredentialsOptions {
  /** The directory (tenant) id; with a client secret or a certificate. */
  readonly tenantId?: string | undefined;
  /** The application (client) id of the app registration; with a secret, a certificate or a token file. */
  readonly clientId?: string | undefined;
  /** The client secret of the app registration; with `tenantId` and `clientId`. */
  readonly clientSecret?: string | undefined;
  /** The path of a PEM or PFX client certificate; with `tenantId` and `clientId`. */
  readonly clientCertificatePath?: string | undefined;
  /** The password of the client certificate. */
  readonly clientCertificatePassword?: string | undefined;
  /**
   * The file of a federated token (AKS workload identity); `tenantId` and `clientId` fall back to
   * `AZURE_TENANT_ID` and `AZURE_CLIENT_ID`. The default chain already reads the pod's own
   * `AZURE_FEDERATED_TOKEN_FILE`; this is for another identity.
   */
  readonly federatedTokenFile?: string | undefined;
  /** The client id of a user-assigned managed identity; the system-assigned one without it. */
  readonly managedIdentityClientId?: string | undefined;
  /** The Entra ID authority of a national cloud, e.g. `https://login.microsoftonline.us`. */
  readonly authorityHost?: string | undefined;
}

/** The fields `azureCredentials.fieldsOf(...)` adds to a config class, as the engine fills them. */
export interface AzureCredentialsFields {
  /** `<PREFIX>_TENANT_ID`. */
  tenantId: string | undefined;
  /** `<PREFIX>_CLIENT_ID`. */
  clientId: string | undefined;
  /** `<PREFIX>_CLIENT_SECRET`, a secret. */
  clientSecret: string | undefined;
  /** `<PREFIX>_CLIENT_CERTIFICATE_PATH`. */
  clientCertificatePath: string | undefined;
  /** `<PREFIX>_CLIENT_CERTIFICATE_PASSWORD`, a secret. */
  clientCertificatePassword: string | undefined;
  /** `<PREFIX>_FEDERATED_TOKEN_FILE`. */
  federatedTokenFile: string | undefined;
  /** `<PREFIX>_MANAGED_IDENTITY_CLIENT_ID`. */
  managedIdentityClientId: string | undefined;
  /** `<PREFIX>_AUTHORITY_HOST`. */
  authorityHost: string | undefined;
}

/**
 * A class the credential fields are added to: the base class of a driver's config.
 * TypeScript asks for `any[]` in the constructor of a mixin's base (TS2545).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a mixin's base constructor must take any[] (TS2545)
export type AzureCredentialsBase = abstract new (...args: any[]) => object;

/** The class `azureCredentials.fieldsOf(base)` gives: the base with the credential fields. */
export type AzureCredentialsFieldsClass<B extends AzureCredentialsBase> = B &
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a mixin's constructor must take any[] (TS2545)
  (abstract new (...args: any[]) => AzureCredentialsFields);

/** Gives the bearer token of a REST call; the shape of `tokenProvider` of `@leyyo/http`. */
export interface AzureBearerProvider {
  /** The token; `timeoutMs` is the time limit of the call it is for (`HttpClient` gives it). */
  (call?: { readonly timeoutMs?: number | undefined }): Promise<string>;
  /**
   * Tells that the called service refused `token` (401): the next call asks for a new one. Optional
   * in the type only, so a plain function is still a `AzureBearerProvider`; `bearerOf` always gives it.
   */
  refuse?(token: string): void;
}

/**
 * The Entra ID credentials of every Leyyo Azure driver: the config fields, a `TokenCredential` of
 * `@azure/identity` built from them, and a bearer token for REST calls. It never gets tokens
 * itself; `@azure/identity` does.
 */
export interface AzureCredentials {
  /**
   * The base class with the credential fields (`AzureCredentialsFields`) as `@Field`s, read under
   * the prefix of the `@Config` that extends it:
   * `class SearchAzureConfig extends azureCredentials.fieldsOf(Object) { ... }` reads
   * `SEARCH_AZURE_TENANT_ID`, `SEARCH_AZURE_CLIENT_SECRET`, ... The client secret and the
   * certificate password are secrets; every field is sealed.
   */
  fieldsOf<B extends AzureCredentialsBase>(base: B): AzureCredentialsFieldsClass<B>;
  /**
   * Whether the options name a source of credentials (a client secret, a certificate, a federated
   * token file or a managed identity); without one the default chain is used.
   */
  hasSource(options: AzureCredentialsOptions): boolean;
  /**
   * A `TokenCredential` for an SDK client: the source the options name, `DefaultAzureCredential`
   * without one (with the tenant, the client id and the managed identity of the options).
   * `@azure/identity` is loaded on the first token.
   * @throws {DeveloperError} `leyyo.cloud.azure.partial-credentials` with a secret or a certificate
   * without `tenantId` and `clientId`, or a certificate password without a certificate;
   * `leyyo.cloud.azure.conflicting-credentials` with two sources.
   */
  credentialOf(options: AzureCredentialsOptions): TokenCredential;
  /**
   * The bearer token of REST calls for the scopes (e.g. `https://graph.microsoft.com/.default`),
   * as `tokenProvider` of an `HttpClient`: kept until five minutes before it expires (or until the
   * refresh time Entra ID gives), one request shared by the calls that wait for it.
   * @throws {DeveloperError} `leyyo.cloud.azure.missing-scope` without a scope.
   */
  bearerOf(credential: TokenCredential, scopes: string | readonly string[]): AzureBearerProvider;
}
