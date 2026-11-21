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
