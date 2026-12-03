import { Alias, DeveloperError, Field, Sealed, Secret, transportPolicy } from '@leyyo/core';
import type { GoogleAuth, GoogleAuthOptions } from 'google-auth-library';
import type {
  GcpBearerProvider,
  GcpCredentials,
  GcpCredentialsBase,
  GcpCredentialsFieldsClass,
  GcpCredentialsOptions,
} from './types.ts';

/** The scope of the tokens when the options give none: every Google Cloud API. */
const CLOUD_PLATFORM = 'https://www.googleapis.com/auth/cloud-platform';

/** The keys of a credentials JSON that name where a token is asked for. */
const TOKEN_KEYS: readonly string[] = [
  'token_uri',
  'token_url',
  'token_info_url',
  'service_account_impersonation_url',
];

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
      ...(subject === undefined ? {} : { clientOptions: { subject } }),
      scopes,
    });
    if (impersonateServiceAccount === undefined) {
      return base;
    }
    const impersonated = new Impersonated({
      sourceClient: await base.getClient(),
      targetPrincipal: impersonateServiceAccount,
      targetScopes: scopes,
    });
    return new Auth({ ...project, authClient: impersonated });
  }

  bearerOf(auth: GoogleAuth): GcpBearerProvider {
    return async () => {
      const token = await auth.getAccessToken();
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
    };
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
