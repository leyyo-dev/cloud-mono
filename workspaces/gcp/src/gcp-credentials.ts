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
  transportPolicy,
} from '@leyyo/core';
import type { GoogleAuth, GoogleAuthOptions } from 'google-auth-library';
import type {
  GcpBearerProvider,
  GcpCredentials,
  GcpCredentialsBase,
  GcpCredentialsFieldsClass,
  GcpCredentialsOptions,
} from './types.ts';
import { FQN } from './leyyo/namespace.ts';

/** The scope of the tokens when the options give none: every Google Cloud API. */
const CLOUD_PLATFORM = 'https://www.googleapis.com/auth/cloud-platform';

/** How long a call waits for a token (30 seconds); google-auth-library sets no limit. */
const READ_TIMEOUT_MS = 30_000;

/** google-auth-library renews at most this long before the end (5 minutes, its default). */
const REFRESH_MARGIN_MS = 300_000;

/**
 * How the clients of google-auth-library renew. A renewal that fails fails its call although the
 * token is still valid, so it starts a minute before the end, not five; a 401 or 403 renews the
 * token and sends the request once more.
 */
const RENEWAL = { eagerRefreshThresholdMillis: 60_000, forceRefreshOnFailure: true } as const;

/** How long a call waits for an early refresh while the current one is still valid (2 seconds). */
const EARLY_WAIT_MS = 2000;

/** The part of a call's own time limit that wait may take. */
const EARLY_WAIT_PART = 4;

/** After an early refresh failed, how long the current one is used before the next try (30 seconds). */
const EARLY_RETRY_MS = 30_000;

const log = logger.named(FQN.of('GcpCredentials'));

/** The keys of a credentials JSON that name where a token is asked for. */
const TOKEN_KEYS: readonly string[] = [
  'token_uri',
  'token_url',
  'token_info_url',
  'service_account_impersonation_url',
];

/** The call a bearer token is for. */
type BearerCall = Parameters<GcpBearerProvider>[0];

class GcpCredentialsImpl implements GcpCredentials {
  fieldsOf<B extends GcpCredentialsBase>(base: B): GcpCredentialsFieldsClass<B> {
    abstract class GcpCredentialsFieldsOf extends base {
      @Field('leyyo.core.PlainText | undefined')
      @Alias('GOOGLE_CLOUD_PROJECT')
      @Sealed()
      projectId: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Secret()
      @Sealed()
      credentialsJson: string | undefined;
      @Field('leyyo.core.PlainText | undefined')
      @Sealed()
      impersonateServiceAccount: string | undefined;
    }
    return GcpCredentialsFieldsOf;
  }

  hasSource(options: GcpCredentialsOptions): boolean {
    return options.credentialsJson !== undefined || options.impersonateServiceAccount !== undefined;
  }

  async authOf(options: GcpCredentialsOptions): Promise<GoogleAuth> {
    const { projectId, impersonateServiceAccount, subject } = options;
    if (subject !== undefined && impersonateServiceAccount !== undefined) {
      throw new DeveloperError(
        'leyyo.cloud.gcp.subject-with-impersonation',
        'Google Cloud credentials act for a user or as a service account, not both',
        {
          hint: 'Domain-wide delegation signs a JWT for the user with the key of the service account; an impersonated service account has no key here.',
          fix: 'Give the key of the service account that has domain-wide delegation (<PREFIX>_CREDENTIALS_JSON or GOOGLE_APPLICATION_CREDENTIALS) and leave <PREFIX>_IMPERSONATE_SERVICE_ACCOUNT out.',
        },
      );
    }
    const credentials = this._parse(options.credentialsJson);
    this._checkTransport(credentials);
    const scopes = options.scopes === undefined ? [CLOUD_PLATFORM] : [...options.scopes];
    const { GoogleAuth: Auth, Impersonated } = await import('google-auth-library');
    const project = projectId === undefined ? {} : { projectId };
    const base = new Auth({
      ...project,
      ...(credentials === undefined ? {} : { credentials }),
      clientOptions: { ...RENEWAL, ...(subject === undefined ? {} : { subject }) },
      scopes,
    });
    if (impersonateServiceAccount === undefined) {
      return base;
    }
    const impersonated = new Impersonated({
      sourceClient: await base.getClient(),
      targetPrincipal: impersonateServiceAccount,
      targetScopes: scopes,
      ...RENEWAL,
    });
    return new Auth({ ...project, authClient: impersonated });
  }

  bearerOf(auth: GoogleAuth): GcpBearerProvider {
    let retryAt = 0;
    const give = async (call?: BearerCall): Promise<string> => {
      const kept = this._agingOf(auth);
      if (kept !== undefined && Date.now() < retryAt) {
        return kept.token;
      }
      const reading = this._tokenOf(auth);
      const failure =
        kept === undefined ? undefined : await this._failureOf(reading, call?.timeoutMs);
      if (kept === undefined || failure === undefined || kept.expiresAt <= Date.now()) {
        return reading;
      }
      if (Date.now() >= retryAt) {
        retryAt = Date.now() + EARLY_RETRY_MS;
        log.warn('a Google Cloud token was not renewed; the current one is used', failure, {
          expiresAt: new Date(kept.expiresAt).toISOString(),
        });
      }
      return kept.token;
    };
    const refuse = (token: string): void => {
      const client = auth.cachedCredential;
      if (client?.credentials.access_token === token) {
        // Over for the library: the next call, also one of an SDK client with this auth, renews it.
        client.setCredentials({ ...client.credentials, expiry_date: 1 });
      }
    };
    return Object.assign(give, { refuse });
  }

  /** The current token of an auth when it is valid and in the time the library renews it. */
  private _agingOf(auth: GoogleAuth): { token: string; expiresAt: number } | undefined {
    const { access_token: token, expiry_date: expiresAt } =
      auth.cachedCredential?.credentials ?? {};
    const leftMs = (expiresAt ?? 0) - Date.now();
    return token && expiresAt && leftMs > 0 && leftMs <= REFRESH_MARGIN_MS
      ? { token, expiresAt }
      : undefined;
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
        provider: 'gcp',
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

  /** The token of the auth, for at most `READ_TIMEOUT_MS`. */
  private async _tokenOf(auth: GoogleAuth): Promise<string> {
    const reading = auth.getAccessToken();
    if (await timeLimits.outlasts(reading, READ_TIMEOUT_MS)) {
      throw new ServiceUnavailableError({
        provider: 'gcp',
        op: 'credentials-timeout',
        timeoutMs: READ_TIMEOUT_MS,
      });
    }
    const token = await reading;
    if (!token) {
      throw new DeveloperError(
        'leyyo.cloud.gcp.no-token',
        'The Google Cloud credentials gave no token',
        {
          hint: 'google-auth-library answers no access token when the credentials cannot give one.',
          fix: 'Check the credential options, GOOGLE_APPLICATION_CREDENTIALS and the scopes.',
        },
      );
    }
    return token;
  }

  /**
   * Reports the token addresses of a credentials JSON to the transport policy of `@leyyo/core`
   * (common-1660): a signed assertion or a subject token goes there, so it is `https` off loopback,
   * with no exception of its own (only the trusted network of the deployment). The
   * `credential_source` of an external account (a metadata server of the platform) is not checked.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(credentials: GoogleAuthOptions['credentials']): void {
    const json = (credentials ?? {}) as Readonly<Record<string, unknown>>;
    for (const key of TOKEN_KEYS) {
      const address = json[key];
      if (typeof address === 'string' && address !== '') {
        transportPolicy.check({
          kind: 'gcp-auth',
          name: key.replace(/_/g, '-'),
          address,
          tls: /^https:/i.test(address) ? 'verified' : 'none',
          hasCredentials: true,
          setting: `the ${key} of the Google Cloud credentials JSON (<PREFIX>_CREDENTIALS_JSON)`,
        });
      }
    }
  }

  /**
   * The credentials of a JSON, `undefined` without one.
   * @throws {DeveloperError} `leyyo.cloud.gcp.invalid-credentials` when it is not a JSON object.
   */
  private _parse(json: string | undefined): GoogleAuthOptions['credentials'] {
    if (json === undefined) {
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      parsed = undefined;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      // Never the JSON itself in the error: it holds a private key.
      throw new DeveloperError(
        'leyyo.cloud.gcp.invalid-credentials',
        'Google Cloud credentials are not a JSON object',
        {
          hint: 'credentialsJson holds the whole content of a service account key or of an external account configuration.',
          fix: 'Put the content of the JSON file into <PREFIX>_CREDENTIALS_JSON, or leave it out and name the file with GOOGLE_APPLICATION_CREDENTIALS.',
        },
      );
    }
    return parsed;
  }
}

/** The credentials of every Leyyo Google Cloud driver. */
export const gcpCredentials: GcpCredentials = new GcpCredentialsImpl();
