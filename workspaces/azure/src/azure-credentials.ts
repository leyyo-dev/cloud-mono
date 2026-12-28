import {
  callDeadline,
  DeveloperError,
  Field,
  logger,
  Sealed,
  Secret,
  ServiceUnavailableError,
  timeLimits,
  transportPolicy,
} from '@leyyo/core';
import type { AccessToken, GetTokenOptions, TokenCredential } from '@azure/core-auth';
import type * as azureIdentity from '@azure/identity';
import type {
  AzureBearerProvider,
  AzureCredentials,
  AzureCredentialsBase,
  AzureCredentialsFieldsClass,
  AzureCredentialsOptions,
} from './types.ts';
import { FQN } from './leyyo/namespace.ts';

/** The module of `@azure/identity`, loaded on the first token. */
type AzureIdentity = typeof azureIdentity;

/** A token is asked for again this long before it expires (5 minutes). */
const REFRESH_MARGIN_MS = 300_000;

/**
 * How long one request for a token may take (30 seconds). MSAL sets no limit, and the calls share a
 * request, so one that never ends would hold every call of the provider.
 */
const READ_TIMEOUT_MS = 30_000;

/** How long a call waits for an early request while the current one is still valid (2 seconds). */
const EARLY_WAIT_MS = 2000;

/** The part of a call's own time limit that wait may take. */
const EARLY_WAIT_PART = 4;

/** After an early request failed, how long the current one is used before the next try (30 seconds). */
const EARLY_RETRY_MS = 30_000;

const log = logger.named(FQN.of('AzureCredentials'));

/** When the request itself is stopped: after the call gave up, so the caller gets the call's error. */
const STOP_AFTER_MS = READ_TIMEOUT_MS + 1000;

/** The Entra ID authorities of Microsoft's clouds, which MSAL knows. */
const MICROSOFT_HOSTS: ReadonlySet<string> = new Set([
  'login.microsoftonline.com',
  'login.microsoftonline.us',
  'login.partner.microsoftonline.cn',
  'login.chinacloudapi.cn',
  'login.windows.net',
  'login.microsoft.com',
  'sts.windows.net',
]);

/** The call a bearer token is for. */
type BearerCall = Parameters<AzureBearerProvider>[0];

class AzureCredentialsImpl implements AzureCredentials {
  /** Builds a credential of `credentialOf` anew: `@azure/identity` keeps a refused token too. */
  private readonly _restarts = new WeakMap<TokenCredential, () => void>();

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
    const host = this._hostOf(authorityHost);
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

  /**
   * The authority of the credentials. One that is no cloud of Microsoft is not known to MSAL, which
   * asks login.microsoftonline.com about it first: in a closed network no token would ever come.
   */
  private _hostOf(authorityHost: string | undefined): {
    authorityHost?: string;
    disableInstanceDiscovery?: boolean;
  } {
    if (authorityHost === undefined) {
      return {};
    }
    const host = URL.canParse(authorityHost) ? new URL(authorityHost).hostname : '';
    return MICROSOFT_HOSTS.has(host)
      ? { authorityHost }
      : { authorityHost, disableInstanceDiscovery: true };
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
    let retryAt = 0;
    const read = async (): Promise<string> => {
      const token = await credential.getToken(list, {
        abortSignal: AbortSignal.timeout(STOP_AFTER_MS),
        requestOptions: { timeout: STOP_AFTER_MS },
      });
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
    const give = async (call?: BearerCall): Promise<string> => {
      const kept = current;
      if (
        kept !== undefined &&
        (!this._isStale(kept) || (this._isValid(kept) && Date.now() < retryAt))
      ) {
        return kept.token;
      }
      const reading = (pending ??= this._within(read()).finally(() => {
        pending = undefined;
      }));
      if (kept === undefined || !this._isValid(kept)) {
        return reading;
      }
      const failure = await this._failureOf(reading, call?.timeoutMs);
      if (failure === undefined || current === undefined || !this._isValid(kept)) {
        return reading;
      }
      if (Date.now() >= retryAt) {
        retryAt = Date.now() + EARLY_RETRY_MS;
        log.warn('an Entra ID token was not renewed; the current one is used', failure, {
          scopes: list,
          expiresAt: new Date(kept.expiresOnTimestamp).toISOString(),
        });
      }
      return kept.token;
    };
    const refuse = (token: string): void => {
      if (current?.token === token) {
        current = undefined;
        this._restarts.get(credential)?.();
      }
    };
    return Object.assign(give, { refuse });
  }

  /**
   * The request, for at most `READ_TIMEOUT_MS`, also when the credential ignores its signal; the
   * next call then starts a new one.
   * @throws {ServiceUnavailableError} `op: 'credentials-timeout'` when it took longer.
   */
  private async _within<T>(reading: Promise<T>): Promise<T> {
    if (await timeLimits.outlasts(reading, READ_TIMEOUT_MS)) {
      throw new ServiceUnavailableError({
        provider: 'azure',
        op: 'credentials-timeout',
        timeoutMs: READ_TIMEOUT_MS,
      });
    }
    return reading;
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
    const credential: TokenCredential = {
      getToken: async (scopes: string | string[], options?: GetTokenOptions) => {
        real ??= import('@azure/identity').then(make);
        return (await real).getToken(scopes, options);
      },
    };
    this._restarts.set(credential, () => {
      real = undefined;
    });
    return credential;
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
        provider: 'azure',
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

  /** Whether a token has not expired. */
  private _isValid(token: AccessToken): boolean {
    return token.expiresOnTimestamp > Date.now();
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
