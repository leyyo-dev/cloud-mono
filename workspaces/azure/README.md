<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
          ░██                           ░██
          ░██                           ░██
 ░███████ ░██ ░███████ ░██    ░██ ░████████
░██    ░██░██░██    ░██░██    ░██░██    ░██
░██       ░██░██    ░██░██    ░██░██    ░██
░██    ░██░██░██    ░██░██   ░███░██   ░███
 ░███████ ░██ ░███████  ░█████░██ ░█████░██

 ░██████  ░█████████░██    ░██░██░████░███████
      ░██      ░███ ░██    ░██░███   ░██    ░██
 ░███████    ░███   ░██    ░██░██    ░█████████
░██   ░██  ░███     ░██   ░███░██    ░██
 ░█████░██░█████████ ░█████░██░██     ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 azure
🟩 credentials
🟩 entra-id
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/cloud-azure

The Entra ID (Azure AD) credentials of every Leyyo Azure driver (broker, bucket, search, document,
widecolumn, email, ...): one set of config fields, a `TokenCredential` of `@azure/identity` built
from them for the SDK clients, and a bearer token for REST calls (Microsoft Graph). It never gets
tokens itself: `@azure/identity` does, loaded only on the first token (cloud-t29, cloud-t34). Importing the package
loads no Azure library, so a driver that opens on first use pays for `@azure/identity` only on
its first call.

The keys of a service (a storage account key or connection string, a Cosmos DB key, a Search
admin key, a Service Bus SAS, an ACS access key) stay the driver's own options: each service reads
them its own way. A driver uses its key when one is set, else `azureCredentials.credentialOf(...)`.

## Config fields

```ts
import { Config, Field } from '@leyyo/core';
import { azureCredentials } from '@leyyo/cloud-azure';

@Config(SEARCH_AZURE_CONFIG, { prefix: 'SEARCH_AZURE', onDemand: true })
export class SearchAzureConfig extends azureCredentials.fieldsOf(Object) {
  @Field('leyyo.core.PlainText')
  endpoint!: string;
}
```

| Field                       | Key (`SEARCH_AZURE` as the prefix)         | Notes                                    |
| --------------------------- | ------------------------------------------ | ---------------------------------------- |
| `tenantId`                  | `SEARCH_AZURE_TENANT_ID`                   | with a secret or a certificate           |
| `clientId`                  | `SEARCH_AZURE_CLIENT_ID`                   | the app registration                     |
| `clientSecret`              | `SEARCH_AZURE_CLIENT_SECRET`               | secret                                   |
| `clientCertificatePath`     | `SEARCH_AZURE_CLIENT_CERTIFICATE_PATH`     | a PEM or PFX file                        |
| `clientCertificatePassword` | `SEARCH_AZURE_CLIENT_CERTIFICATE_PASSWORD` | secret                                   |
| `federatedTokenFile`        | `SEARCH_AZURE_FEDERATED_TOKEN_FILE`        | AKS workload identity of another app     |
| `managedIdentityClientId`   | `SEARCH_AZURE_MANAGED_IDENTITY_CLIENT_ID`  | a user-assigned managed identity         |
| `authorityHost`             | `SEARCH_AZURE_AUTHORITY_HOST`              | Entra ID of a national cloud or your own |

Every field is sealed. One source at most: a client secret, a client certificate, a federated
token file or a managed identity. Without one, `DefaultAzureCredential` (environment, the pod's
workload identity, managed identity, then Azure CLI, Azure Developer CLI and PowerShell); in
production set `AZURE_TOKEN_CREDENTIALS=prod` so the developer tools are never tried. Two sources,
a secret or a certificate without `tenantId` and `clientId`, and a certificate password without a
certificate are `DeveloperError`s (`leyyo.cloud.azure.conflicting-credentials`,
`.partial-credentials`).

Since 2026-12-02 (common-1660) an `authorityHost` off loopback is `https` only: a plain `http://`
one is refused by the transport policy of `@leyyo/core` when the credential is made
(`leyyo.core.transport.refused`), as the client secret, the certificate's assertion or the
federated token go there. It takes no `insecure` of its own; only the trusted network of the
deployment (`TRANSPORT_TRUSTED_HOSTS` with `TRANSPORT_TRUSTED_REASON`) lets a plain one through.

**Behaviour change (2026-12-25):** an `authorityHost` that is no cloud of Microsoft is used without
asking `login.microsoftonline.com` about it (`disableInstanceDiscovery`), so it works in a network
without a way out. A token that does not come within 30 seconds is `ServiceUnavailableError` with
`op: 'credentials-timeout'`; the wait had no end before.

## Credentials and bearer tokens

```ts
const credential = azureCredentials.credentialOf(options); // for an SDK client
new SearchIndexClient(endpoint, indexName, credential);

// tokenProvider of an HttpClient (@leyyo/http)
const tokenProvider = azureCredentials.bearerOf(credential, 'https://graph.microsoft.com/.default');
```

`bearerOf` keeps a token until five minutes before it expires (or until the refresh time Entra ID
gives), and the calls that wait for one share a request.

**Behaviour change (2026-12-25):** when that early request fails, or takes longer than 2 seconds, the calls
go on with the current one until it expires, with a warning; the next try is 30 seconds later
(cloud-t75). Before, they failed although it was still valid. A call with a time limit waits at most a
quarter of it: the `timeoutMs` its client gives (`tokenProvider({ timeoutMs })`) or the time left of
the incoming call (`callDeadline`; cloud-t78).

**Behaviour change (2026-12-25):** `tokenProvider.refuse(token)` tells that the called service refused
a token (401): it is not given again (cloud-t78), and a credential of `credentialOf` is built anew,
since `@azure/identity` keeps its tokens too (cloud-t79); a managed identity's tokens are kept for the
whole process, and a credential of your own may give the same token again. The `HttpClient` of `@leyyo/http`
calls it from the version that has `RefusableTokenProvider` on; a function wrapped around the
provider has to pass `refuse` on.
