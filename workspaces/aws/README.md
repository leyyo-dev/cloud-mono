<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
          ░██                           ░██
          ░██                           ░██
 ░███████ ░██ ░███████ ░██    ░██ ░████████  ░██████ ░██    ░██    ░██ ░███████
░██    ░██░██░██    ░██░██    ░██░██    ░██░██████░██░██    ░██    ░██░██
░██       ░██░██    ░██░██    ░██░██    ░██  ░███████ ░██  ░████  ░██  ░███████
░██    ░██░██░██    ░██░██   ░███░██   ░███ ░██   ░██  ░██░██ ░██░██         ░██
 ░███████ ░██ ░███████  ░█████░██ ░█████░██  ░█████░██  ░███   ░███    ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 aws
🟩 credentials
🟩 sigv4
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/cloud-aws

The AWS credentials of every Leyyo AWS driver (broker, bucket, columnar, document, graphdb, llm,
queue, vector, email, sms): one set of config fields, a credential provider of the AWS SDK built
from them, and an AWS SigV4 signer of `@leyyo/http-signers` on that provider. It never resolves
credentials itself: `@aws-sdk/credential-providers` does, loaded only on the first read (cloud-t12, cloud-t61).
Importing the package loads no AWS library: the providers load on the first credential read and
`@leyyo/http-signers` on the first signed request, so a driver that opens on first use pays for
them only on its first call.

## Config fields

A driver's config class extends `awsCredentials.fieldsOf(Base)`; the fields are read under the
prefix of its own `@Config`:

```ts
import { Config, Field } from '@leyyo/core';
import { awsCredentials } from '@leyyo/cloud-aws';

@Config(QUEUE_AWS_CONFIG, { prefix: 'QUEUE_AWS', onDemand: true })
export class QueueAwsConfig extends awsCredentials.fieldsOf(Object) implements QueueAwsOptions {
  @Field('leyyo.core.PlainText | undefined')
  endpoint: string | undefined;
}
```

| Field                  | Key (`QUEUE_AWS` as the prefix)     | Notes                                       |
| ---------------------- | ----------------------------------- | ------------------------------------------- |
| `region`               | `QUEUE_AWS_REGION`, or `AWS_REGION` | the SDK's own lookup when missing           |
| `accessKeyId`          | `QUEUE_AWS_ACCESS_KEY_ID`           | secret; with `secretAccessKey`              |
| `secretAccessKey`      | `QUEUE_AWS_SECRET_ACCESS_KEY`       | secret                                      |
| `sessionToken`         | `QUEUE_AWS_SESSION_TOKEN`           | secret; temporary keys only                 |
| `profile`              | `QUEUE_AWS_PROFILE`                 | a profile of `~/.aws/config`, SSO included  |
| `roleArn`              | `QUEUE_AWS_ROLE_ARN`                | a role assumed with the base credentials    |
| `roleSessionName`      | `QUEUE_AWS_ROLE_SESSION_NAME`       | the SDK makes one when missing              |
| `externalId`           | `QUEUE_AWS_EXTERNAL_ID`             | `AssumeRole` only                           |
| `webIdentityTokenFile` | `QUEUE_AWS_WEB_IDENTITY_TOKEN_FILE` | with `roleArn`: `AssumeRoleWithWebIdentity` |

Every field is sealed. The base credentials come from one source at most: the keys, a profile or
a web identity token file; without any, the SDK's default chain (environment, shared files and
SSO, the pod's own IRSA variables, container and instance roles). `roleArn` assumes a role with
them. Half a key pair, a session token without keys, two sources, an external id with a web
identity, and a session name, an external id or a token file without `roleArn` are
`DeveloperError`s (`leyyo.cloud.aws.partial-credentials`, `.conflicting-credentials`,
`.missing-role`).

## Providers

```ts
// Always a provider: the default chain without a source.
const provider = awsCredentials.providerOf(options);
// For an SDK client: undefined without a source, so the client keeps its own chain.
new SQSClient({ region, credentials: awsCredentials.sdkProviderOf(options) });
```

The provider keeps the credentials until five minutes before they expire, and the calls that
wait for a read share it. **Behaviour change (2026-12-25):** a read may take 30 seconds;
then its calls fail with `ServiceUnavailableError` (`op: 'credentials-timeout'`) and the next one reads
again. Before, an STS that never answered held every call.

**Behaviour change (2026-12-25):** when that early read fails, or takes longer than 2 seconds, the calls
go on with the current credentials until they expire, with a warning; the next try is 30 seconds later
(cloud-t74). Before, they failed although they were still valid. A call with a time limit waits at most
a quarter of it: the time left of the incoming call (`callDeadline`), and for `signerOf` the
`timeoutMs` of the request, when `@leyyo/http` gives it (cloud-t80). An SDK client does not say its limit.

## Signing plain HTTP calls

```ts
const signer = awsCredentials.signerOf({ credentials: provider, region, service: 'neptune-db' });
const headers = await signer({ method: 'POST', url, headers: {}, body, isStreamBody: false });
```

`signerOf` gives a `signer` of `HttpClient` (`@leyyo/http`): the credentials are read once per
request, so one signature never mixes two of them (cloud-t24), and `awsSigV4Signer` of `@leyyo/http-signers`
signs with them (a session token only when the credentials have one). `@leyyo/http` and
`@leyyo/http-signers` are optional peers, needed only by `signerOf`; the signers are loaded on the
first request.
