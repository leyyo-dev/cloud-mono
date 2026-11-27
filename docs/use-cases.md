# Use cases

## AWS credentials, one config for every driver (2026-11-22)

**Situation.** Velo sends its order events over SNS and SQS, keeps its bike photos in S3, its
sessions in DynamoDB and asks Bedrock for route summaries. In production every pod runs with its
own IAM role (IRSA); on a laptop a developer uses an SSO profile; one job reads another account's
bucket through an assumed role with an external id. Each driver had its own credential fields:
some only took a pair of keys, others a session token, none a profile or a role.

**In NestJS.** Each module builds its SDK clients by hand and wires its own credential provider.

**What Leyyo offers.** `awsCredentials.fieldsOf(Base)` of `@leyyo/cloud-aws` gives every AWS
driver the same fields under its own prefix (`QUEUE_AWS_PROFILE`, `LLM_BEDROCK_ROLE_ARN`, ...):
region, keys and session token, profile, role with session name and external id, web identity
token file. `awsCredentials.providerOf(options)` turns them into a provider of the AWS SDK's own
`@aws-sdk/credential-providers` (nothing is resolved by hand), and `signerOf(...)` signs plain
HTTP calls (Neptune) with `awsSigV4Signer` of `@leyyo/http-signers` on the same provider.

**What it brings.** One way to say where a driver's credentials come from, checked the same way
(half a key pair, two sources, a role option without a role are developer errors), with the
default chain of the SDK when nothing is set.

**cloud-u5** cloud-t10, cloud-t12, cloud-t13, cloud-t15, cloud-t23

**cloud-e52** cloud-t11, cloud-t14, cloud-t20, cloud-t22

**cloud-d53** cloud-t17, cloud-t18, cloud-t19, cloud-t25

## Azure credentials without secrets in the cluster (2026-11-22)

**Situation.** Velo sends mail from Microsoft 365, keeps files in Blob Storage and documents in
Cosmos DB. In AKS the pods have a workload identity; one legacy job still uses an app secret,
another a certificate; on a laptop the developer is signed in with the Azure CLI. Each driver
asked for its own client id and secret.

**In NestJS.** `@azure/identity` set up by hand in every module, one credential class per case.

**What Leyyo offers.** `azureCredentials.fieldsOf(Base)` of `@leyyo/cloud-azure` gives every Azure
driver the Entra ID fields under its own prefix (tenant, client id, secret, certificate, federated
token file, managed identity, authority host). `credentialOf(options)` picks the credential of
`@azure/identity`, or `DefaultAzureCredential` without a source, and loads it only at the first
token; `bearerOf(credential, scopes)` is the token provider of a REST client (Microsoft Graph).
A service's own key (an account key, a connection string) stays the driver's option.

**What it brings.**

- A workload identity, a managed identity or a secret is configuration; the code is the same.
- A token is kept until five minutes before it expires; concurrent calls share one request.

**cloud-u6** cloud-t28, cloud-t30, cloud-t32, cloud-t33, cloud-t34, cloud-t37

**cloud-e54** cloud-t29, cloud-t31, cloud-t38

**cloud-d55** cloud-t35, cloud-t36, cloud-t39

## Google Cloud credentials: ADC, a key or impersonation (2026-11-22)

**Situation.** Velo keeps exports in BigQuery and files in Cloud Storage. On GKE the pods use
Workload Identity through Application Default Credentials; a partner's job acts as a service
account of another project; Gmail sends for a Workspace user through domain-wide delegation.

**In NestJS.** `google-auth-library` set up by hand in every module, the key file path in each.

**What Leyyo offers.** `gcpCredentials.fieldsOf(Base)` of `@leyyo/cloud-gcp` gives every Google
driver the project, the credentials JSON (a key or Workload Identity Federation) and a service
account to impersonate. `authOf(options)` answers the `GoogleAuth` for the SDK clients, ADC when
nothing is set; `bearerOf(auth)` is the token provider of a REST client. `subject` acts for a
Workspace user with the key of the service account.

**What it brings.**

- ADC, a key and impersonation are configuration; the key's content never shows in an error.
- Acting for a user with an impersonated account, which has no key to sign with, fails at once.

**cloud-u7** cloud-t42, cloud-t43, cloud-t44, cloud-t45, cloud-t48

**cloud-e56** cloud-t47

**cloud-d57** cloud-t46, cloud-t49

## Credentials that refresh without a thundering herd (2026-11-22)

**Situation.** A hundred requests arrive the moment an assumed role's credentials expire; each
would ask STS for new ones, and STS throttles the pod.

**In NestJS.** Each SDK client caches its own credentials; a provider written by hand often
does not.

**What Leyyo offers.** The providers of `@leyyo/cloud-aws` and the bearers of `@leyyo/cloud-azure`
keep what they got, share one request among concurrent callers, and ask again five minutes before
the credentials expire. A signer of plain HTTP calls reads its provider once per request.

**What it brings.**

- One call to STS or Entra ID per refresh, not one per request.

**cloud-u8** cloud-t16, cloud-t24, cloud-t37

**cloud-e58** cloud-t38

## One copy of a credential package per process (2026-11-22)

**Situation.** A service depends on two drivers that each bring `@leyyo/cloud-aws`, at different
versions. Two copies would keep two caches of credentials and two sets of checks.

**In NestJS.** Duplicate packages go unnoticed until two copies behave differently.

**What Leyyo offers.** Each package registers itself on `globalThis` under a shared symbol;
loading a second copy throws a duplicate-package error with its name.

**What it brings.**

- The duplicate shows at the start, with the package to deduplicate.

**cloud-u9** cloud-t26, cloud-t40, cloud-t50

**cloud-d59** cloud-t27, cloud-t41, cloud-t51

## A service that never signs a request never loads the AWS SDK (2026-11-27)

**Situation.** Velo's report service has a Neptune driver for one nightly job and a Bedrock driver
for a rarely used summary; both depend on `@leyyo/cloud-aws`. Most pods never run either, yet each
pod would load the AWS credential providers and the SigV4 signers at start just because the
drivers import the package. The same holds for an Azure or a Google Cloud driver that is never
called.

**In NestJS.** A module that imports an SDK at the top of a file loads it when the application
starts, whether a request ever needs it or not.

**What Leyyo offers.** Importing `@leyyo/cloud-aws`, `@leyyo/cloud-azure` or `@leyyo/cloud-gcp`
loads no cloud library. The AWS SDK's providers load on the first credential read and
`@leyyo/http-signers` on the first signed request; `@azure/identity` on the first token;
`google-auth-library` on the first `authOf`. A driver that opens on first use pays for them only
on its first call.

**What it brings.**

- A pod that never calls the driver never loads the cloud's library: a faster start and less memory.
- The cost moves to the first call, the only one that needs it.

**cloud-u63** cloud-t61, cloud-t62
