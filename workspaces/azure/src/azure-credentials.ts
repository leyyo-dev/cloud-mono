import { DeveloperError, Field, Sealed, Secret, transportPolicy } from '@leyyo/core';
import type { AccessToken, GetTokenOptions, TokenCredential } from '@azure/core-auth';
import type * as azureIdentity from '@azure/identity';
import type {
  AzureBearerProvider,
  AzureCredentials,
  AzureCredentialsBase,
  AzureCredentialsFieldsClass,
  AzureCredentialsOptions,
} from './types.ts';

/** The module of `@azure/identity`, loaded on the first token. */
type AzureIdentity = typeof azureIdentity;

/** A token is asked for again this long before it expires (5 minutes). */
const REFRESH_MARGIN_MS = 300_000;

class AzureCredentialsImpl implements AzureCredentials {
  fieldsOf<B extends AzureCredentialsBase>(base: B): AzureCredentialsFieldsClass<B> {
    abstract class AzureCredentialsFieldsOf extends base {
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      tenantId: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      clientId: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Secret()
      @Sealed()
      clientSecret: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      clientCertificatePath: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Secret()
      @Sealed()
      clientCertificatePassword: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      federatedTokenFile: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      managedIdentityClientId: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      authorityHost: string | undefined;
    }
    return AzureCredentialsFieldsOf;
  }

  hasSource(options: AzureCredentialsOptions): boolean {
    return this._sourcesOf(options).length > 0;
  }

  credentialOf(options: AzureCredentialsOptions): TokenCredential {
    this._check(options);
    const { tenantId, clientId, authorityHost } = options;
    if (authorityHost !== undefined) {
      // The secret, the certificate's assertion or the federated token go there (common-1660):
      // https off loopback, with no exception of its own; only the trusted network of the
      // deployment lets a plain one through.
      transportPolicy.check({
        kind: 'azure-identity',
        name: 'credentials',
        address: authorityHost,
        tls: /^https:/i.test(authorityHost) ? 'verified' : 'none',
        hasCredentials: true,
        setting: 'the authorityHost of the Azure credentials (<PREFIX>_AUTHORITY_HOST)',
      });
    }
    const host = authorityHost === undefined ? {} : { authorityHost };
    const {
      clientSecret,
      clientCertificatePath,
      clientCertificatePassword,
      federatedTokenFile,
      managedIdentityClientId,
    } = options;
    if (clientSecret !== undefined && tenantId !== undefined && clientId !== undefined) {
      return this._lazy(
        (m) => new m.ClientSecretCredential(tenantId, clientId, clientSecret, host),
      );
    }
    if (clientCertificatePath !== undefined && tenantId !== undefined && clientId !== undefined) {
      return this._lazy(
        (m) =>
          new m.ClientCertificateCredential(
            tenantId,
            clientId,
            {
              certificatePath: clientCertificatePath,
              ...(clientCertificatePassword === undefined
                ? {}
                : { certificatePassword: clientCertificatePassword }),
            },
            host,
          ),
      );
    }
    if (federatedTokenFile !== undefined) {
      return this._lazy(
        (m) =>
          new m.WorkloadIdentityCredential({
            tokenFilePath: federatedTokenFile,
            ...(tenantId === undefined ? {} : { tenantId }),
            ...(clientId === undefined ? {} : { clientId }),
            ...host,
          }),
      );
    }
    if (managedIdentityClientId !== undefined) {
      return this._lazy(
        (m) => new m.ManagedIdentityCredential({ clientId: managedIdentityClientId }),
      );
    }
    return this._lazy(
      (m) =>
        new m.DefaultAzureCredential({
          ...(tenantId === undefined ? {} : { tenantId }),
          ...(clientId === undefined ? {} : { workloadIdentityClientId: clientId }),
          ...host,
        }),
    );
  }

  bearerOf(credential: TokenCredential, scopes: string | readonly string[]): AzureBearerProvider {
    const list = typeof scopes === 'string' ? [scopes] : [...scopes];
    if (list.length === 0 || list.some((i) => !i)) {
      throw new DeveloperError(
        'leyyo.cloud.azure.missing-scope',
        'An Azure bearer token needs its scopes',
        {
          hint: 'Entra ID gives a token for the scopes of one resource, e.g. https://graph.microsoft.com/.default.',
          fix: 'Give the scope of the resource the calls go to.',
        },
      );
    }
    let current: AccessToken | undefined;
    let pending: Promise<string> | undefined;
    const read = async (): Promise<string> => {
      const token = await credential.getToken(list);
      if (token === null) {
        throw new DeveloperError(
          'leyyo.cloud.azure.no-token',
          'The Azure credential gave no token',
          {
            scopes: list,
            hint: 'A TokenCredential answers null when it cannot give a token for the scopes.',
            fix: 'Check the credential options and the scopes.',
          },
        );
      }
      current = token;
      return token.token;
    };
    return () => {
      if (current !== undefined && !this._isStale(current)) {
        return Promise.resolve(current.token);
      }
      pending ??= read().finally(() => {
        pending = undefined;
      });
      return pending;
    };
  }

  /** The sources of credentials the options name. */
  private _sourcesOf(options: AzureCredentialsOptions): string[] {
    return (
      [
        'clientSecret',
        'clientCertificatePath',
        'federatedTokenFile',
        'managedIdentityClientId',
      ] as const
    ).filter((i) => options[i] !== undefined);
  }

  /**
   * Checks that the options name one source at most, completely.
   * @throws {DeveloperError} as `credentialOf`.
   */
  private _check(options: AzureCredentialsOptions): void {
    const sources = this._sourcesOf(options);
    if (sources.length > 1) {
      throw new DeveloperError(
        'leyyo.cloud.azure.conflicting-credentials',
        'Azure credentials name more than one source',
        {
          sources,
          hint: 'An Entra ID identity comes from one place: a client secret, a certificate, a federated token file or a managed identity.',
          fix: 'Keep one of <PREFIX>_CLIENT_SECRET, <PREFIX>_CLIENT_CERTIFICATE_PATH, <PREFIX>_FEDERATED_TOKEN_FILE and <PREFIX>_MANAGED_IDENTITY_CLIENT_ID.',
        },
      );
    }
    const needsApp =
      (options.clientSecret !== undefined || options.clientCertificatePath !== undefined) &&
      (options.tenantId === undefined || options.clientId === undefined);
    if (
      needsApp ||
      (options.clientCertificatePassword !== undefined &&
        options.clientCertificatePath === undefined)
    ) {
      throw new DeveloperError(
        'leyyo.cloud.azure.partial-credentials',
        'Azure app credentials need the tenant, the client id and the secret or certificate',
        {
          hint: 'A client secret or certificate belongs to one app registration of one tenant; a certificate password belongs to a certificate.',
          fix: 'Set <PREFIX>_TENANT_ID and <PREFIX>_CLIENT_ID with <PREFIX>_CLIENT_SECRET or <PREFIX>_CLIENT_CERTIFICATE_PATH, or none of them to use the default chain.',
        },
      );
    }
  }

  /** A credential that loads `@azure/identity` and builds the real one on its first token. */
  private _lazy(make: (m: AzureIdentity) => TokenCredential): TokenCredential {
    let real: Promise<TokenCredential> | undefined;
    return {
      getToken: async (scopes: string | string[], options?: GetTokenOptions) => {
        real ??= import('@azure/identity').then(make);
        return (await real).getToken(scopes, options);
      },
    };
  }

  /** Whether a token expires within `REFRESH_MARGIN_MS`, or its refresh time has come. */
  private _isStale(token: AccessToken): boolean {
    const now = Date.now();
    return (
      token.expiresOnTimestamp - now < REFRESH_MARGIN_MS ||
      (token.refreshAfterTimestamp !== undefined && token.refreshAfterTimestamp <= now)
    );
  }
}

/** The Entra ID credentials of every Leyyo Azure driver. */
export const azureCredentials: AzureCredentials = new AzureCredentialsImpl();
