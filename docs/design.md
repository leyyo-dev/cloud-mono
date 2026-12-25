# Design

## Why a repository of its own

Every Leyyo driver that calls a cloud used to read its own credential fields, each a little
different: some took only a pair of keys, others a session token, none a profile, a role or a web
identity. cloud-mono holds one config and one resolver per cloud, so every driver of that cloud
says where its credentials come from the same way, checked the same way (decided 2026-11-22; first
written as `@leyyo/util-aws` in util-mono, moved here the same day).

The packages are not providers (`prv`): they register no area and hold no connection. A driver
extends its config class with the package's fields, resolves them when it opens, and gives the
result to its own SDK client or to a signer of `@leyyo/http-signers`.

Importing a package loads no cloud library (cloud-60): each library is imported only with
`import type` and `await import(...)`, never as a value at the top of a module, so a driver that
opens on first use (`dsr.3.8`) loads it only on its first call. `[cloud-t29]`, `[cloud-t61]` and
`[cloud-t62]` check it.

## @leyyo/cloud-aws

- `awsCredentials.fieldsOf(Base)`: a mixin with `region` (alias `AWS_REGION`), `accessKeyId`,
  `secretAccessKey`, `sessionToken` (secrets), `profile`, `roleArn`, `roleSessionName`,
  `externalId`, `webIdentityTokenFile`; every field sealed. A mixin, not a base class, because the
  drivers' configs already extend their area's config class (`LlmConfig`, `BucketCommonConfig`).
- `providerOf(options)`: an `AwsCredentialIdentityProvider` of `@aws-sdk/credential-providers`:
  the keys as they are, `fromNodeProviderChain({ profile })`, `fromTokenFile(...)` for a web
  identity, and `fromTemporaryCredentials(...)` on top of them for a role. Without a source, the
  default chain (environment, shared files and SSO, the pod's IRSA variables, container and
  instance roles). The library is loaded on the first read; the credentials are kept until five
  minutes before they expire, and concurrent reads share one call. An early read that fails or is
  slow gives the current ones until they expire, with a warning (2026-12-25; the tokens of Azure
  and Google Cloud alike).
- `sdkProviderOf(options)`: `undefined` without a source, so an SDK client keeps its own default
  chain (which takes the client's region and config); the options are still checked.
- `signerOf({ credentials, region, service })`: a `RequestSigner` of `@leyyo/http` that reads the
  provider once per request and signs with `awsSigV4Signer` of `@leyyo/http-signers` (loaded on
  the first request). `awsSigV4Signer` reads the key id, the secret and the token one by one, so a
  provider given to it directly could mix two credentials when they are renewed between the reads.
- The options are checked: half a key pair or a session token without keys
  (`leyyo.cloud.aws.partial-credentials`), two sources of base credentials or an external id with
  a web identity (`.conflicting-credentials`), a token file, a session name or an external id
  without `roleArn` (`.missing-role`).

Consumers: broker-mono/aws, bucket-mono/aws and s3, columnar-mono/redshift (Data API),
document-mono/dynamodb, graphdb-mono/neptune (signer), llm-mono/bedrock, queue-mono/aws,
vector-mono/aws; email-mono/ses and sms-mono/aws later.

## @leyyo/cloud-azure

- Only the Entra ID identity is shared (decided 2026-11-22): `tenantId`, `clientId`,
  `clientSecret` and `clientCertificatePassword` (secrets), `clientCertificatePath`,
  `federatedTokenFile`, `managedIdentityClientId`, `authorityHost`, every field sealed, through
  `azureCredentials.fieldsOf(Base)`. The keys of a service (an account key, a connection string, a
  Cosmos DB or Search key, a SAS, an ACS access key) mean something else in every service, so they
  stay the driver's own options; a driver uses its key when one is set.
- `credentialOf(options)`: a `TokenCredential` that loads `@azure/identity` on its first token:
  `ClientSecretCredential`, `ClientCertificateCredential`, `WorkloadIdentityCredential`,
  `ManagedIdentityCredential`, or `DefaultAzureCredential` without a source (decided 2026-11-22,
  the closest to AWS's default chain; `AZURE_TOKEN_CREDENTIALS=prod` keeps the developer tools out
  in production). Azure SDK clients have no default chain of their own, so there is no
  `sdkCredentialOf`.
- `bearerOf(credential, scopes)`: the `tokenProvider` of an `HttpClient` for REST calls (Microsoft
  Graph), keeping the token until five minutes before it expires or its refresh time.
- A token a service refused (2026-12-25): the provider of `bearerOf` has `refuse(token)`, called by the
  client that got the 401. `@azure/identity` has no public way to skip its cache, so a credential of
  `credentialOf` is built anew.
- The checks: two sources (`leyyo.cloud.azure.conflicting-credentials`), a secret or a certificate
  without the tenant and the client id, a certificate password without a certificate
  (`.partial-credentials`), a bearer without scopes (`.missing-scope`), a credential that gives
  no token (`.no-token`).

Consumers: broker-mono/azure, bucket-mono/azure, search-mono/azure, document-mono/cosmos,
widecolumn-mono/azure; email-mono/azure (Graph) and the ACS drivers of email-mono and sms-mono
later. server-mono/azure (Azure Functions) reads no credentials.

## @leyyo/cloud-gcp

- Fields (decided 2026-11-22): `projectId` (alias `GOOGLE_CLOUD_PROJECT`), `credentialsJson`
  (secret: a service account key or the external account configuration of Workload Identity
  Federation) and `impersonateServiceAccount`, every field sealed, through
  `gcpCredentials.fieldsOf(Base)`; `scopes` only in code (`cloud-platform` by default).
- No key file option (decided 2026-11-22): `google-auth-library` deprecates `keyFilename`, ADC
  reads the file of `GOOGLE_APPLICATION_CREDENTIALS`, and a driver with a key of its own takes
  the content in `credentialsJson`.
- `authOf(options)` is async (decided 2026-11-22): impersonation needs the source client, which ADC
  finds asynchronously, and every driver builds its client in an async `open()`. It gives a
  `GoogleAuth` for the `authClient` option of the SDK clients: the JSON's credentials or ADC,
  wrapped in `Impersonated` when a service account is to be acted as. `google-auth-library` is
  loaded on the first call.
- `bearerOf(auth)`: the `tokenProvider` of an `HttpClient`; `google-auth-library` keeps and
  refreshes the token.
- The renewal of the SDK clients is set by options of `google-auth-library` in `authOf`
  (2026-12-25), not by a wrapper around its clients: a wrapper would have to imitate `AuthClient`
  for every SDK. `eagerRefreshThresholdMillis: 0` is ignored by the library, and a minute leaves room for
  clocks and requests on their way.
- `subject` (decided 2026-11-22, for Gmail): the Workspace user of domain-wide delegation, in
  code only, given to google-auth-library as `clientOptions.subject`. It needs a service account
  key; with `impersonateServiceAccount` it is refused, since the impersonated account has no key
  to sign the user's JWT with.
- The API key of a service (Gemini) stays the driver's own option.

Consumers: bucket-mono/gcs, columnar-mono/bigquery, widecolumn-mono/bigtable,
document-mono/firestore, newsql-mono/spanner, broker-mono/gcp, llm-mono/google; email-mono/gmail
(a service account JWT of its own today) later. server-mono/gcp (Cloud Functions) reads no
credentials.
