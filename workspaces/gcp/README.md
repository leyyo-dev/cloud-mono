<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
          ░██                           ░██
          ░██                           ░██
 ░███████ ░██ ░███████ ░██    ░██ ░████████        ░████████ ░███████ ░████████
░██    ░██░██░██    ░██░██    ░██░██    ░██░██████░██    ░██░██    ░██░██    ░██
░██       ░██░██    ░██░██    ░██░██    ░██       ░██    ░██░██       ░██    ░██
░██    ░██░██░██    ░██░██   ░███░██   ░███       ░██   ░███░██    ░██░███   ░██
 ░███████ ░██ ░███████  ░█████░██ ░█████░██        ░█████░██ ░███████ ░██░█████
                                                         ░██          ░██
                                                   ░███████           ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 gcp
🟩 google-cloud
🟩 credentials
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/cloud-gcp

The credentials of every Leyyo Google Cloud driver (bucket, columnar, widecolumn, document,
newsql, broker, llm, email, ...): one set of config fields, a `GoogleAuth` of
`google-auth-library` built from them for the SDK clients (`authClient`), and an access token for
REST calls. It never gets tokens itself: `google-auth-library` does, loaded on the first
`authOf` (cloud-t43, cloud-t62). Importing the package loads no Google library, so a driver that opens on first use pays
for it only on its first call.

The API key of a service (Gemini) stays the driver's own option.

## Config fields

```ts
import { Config, Field } from '@leyyo/core';
import { gcpCredentials } from '@leyyo/cloud-gcp';

@Config(BUCKET_GCS_CONFIG, { prefix: 'BUCKET_GCS', onDemand: true })
export class BucketGcsConfig extends gcpCredentials.fieldsOf(BucketCommonConfig) {
  @Field('leyyo.core.PlainText | undefined')
  apiEndpoint: string | undefined;
}
```

| Field                       | Key (`BUCKET_GCS` as the prefix)                   | Notes                                                                         |
| --------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| `projectId`                 | `BUCKET_GCS_PROJECT_ID`, or `GOOGLE_CLOUD_PROJECT` | the one of the credentials when missing                                       |
| `credentialsJson`           | `BUCKET_GCS_CREDENTIALS_JSON`                      | secret; a service account key or a Workload Identity Federation configuration |
| `impersonateServiceAccount` | `BUCKET_GCS_IMPERSONATE_SERVICE_ACCOUNT`           | the email of a service account to act as                                      |

Every field is sealed. Without a JSON, Application Default Credentials: the file of
`GOOGLE_APPLICATION_CREDENTIALS`, the gcloud user, GKE workload identity, the metadata server.
There is no key file option: `google-auth-library` deprecates `keyFilename`, ADC reads the file of
`GOOGLE_APPLICATION_CREDENTIALS` itself, and a driver that needs a key of its own takes the
file's content in `credentialsJson`. With `impersonateServiceAccount` the base credentials (the
JSON or ADC) need `roles/iam.serviceAccountTokenCreator` on that account. The scopes are
`cloud-platform` unless the options give others in code. A JSON that is not an object is
`leyyo.cloud.gcp.invalid-credentials` (the error never shows it; cloud-t46).

Since 2026-12-02 (common-1660) the token addresses of a credentials JSON (`token_uri` of a service
account key, `token_url`, `token_info_url` and `service_account_impersonation_url` of an external
account) are `https` only off loopback: a plain `http://` one is refused by the transport policy of
`@leyyo/core` in `authOf` (`leyyo.core.transport.refused`), as a signed assertion or a subject
token goes there. They take no `insecure` of their own; only the trusted network of the deployment
(`TRANSPORT_TRUSTED_HOSTS` with `TRANSPORT_TRUSTED_REASON`) lets a plain one through. The
`credential_source` of an external account (the platform's metadata server) is not checked.

## Acting for a Workspace user

`subject` (in code) is the Google Workspace user a service account acts for, through domain-wide
delegation: Gmail sends as that mailbox. It needs a service account key (`credentialsJson` or the
file of `GOOGLE_APPLICATION_CREDENTIALS`) whose client id is allowed the scopes in the Admin
console, and never goes with `impersonateServiceAccount`
(`leyyo.cloud.gcp.subject-with-impersonation`, cloud-t49).

```ts
const auth = await gcpCredentials.authOf({
  ...options,
  subject: 'orders@velo.example',
  scopes: ['https://www.googleapis.com/auth/gmail.send'],
});
```

## Auth and access tokens

```ts
const auth = await gcpCredentials.authOf(options); // in the driver's async open()
new Storage({ projectId, authClient: auth });

// tokenProvider of an HttpClient (@leyyo/http)
const tokenProvider = gcpCredentials.bearerOf(auth);
```

**Behaviour change (2026-12-25):** a call waits at most 30 seconds for a token, then it fails with
`ServiceUnavailableError` (`op: 'credentials-timeout'`). Before, a token endpoint or a metadata
server that never answered held every call.

**Behaviour change (2026-12-25):** google-auth-library renews a token 5 minutes before it expires.
When that fails, or takes longer than 2 seconds, `bearerOf` goes on with the current one until it
expires, with a warning; the next try is 30 seconds later (cloud-t76). Before, the calls failed
although it was still valid. A call with a time limit waits at most a quarter of it: the `timeoutMs`
its client gives or the time left of the incoming call (`callDeadline`). `tokenProvider.refuse(token)`
tells that the called service refused a token (401): the next call gets a new one (cloud-t82).

**Behaviour change (2026-12-25):** a Google SDK client given the `auth` itself renews on its own, now a
minute before the end (`eagerRefreshThresholdMillis`), not five: a token endpoint that is down fails
no call before that. Its requests over HTTP answered with 401 or 403 renew the token and go once more
(`forceRefreshOnFailure`), so a denied call costs a token and a second request (cloud-t81). Not
covered: the last minute, a renewal that hangs (the call's own time limit ends it), a refused
token of a gRPC client, and the credentials file of an impersonated service account, whose client
the library builds without these options.
