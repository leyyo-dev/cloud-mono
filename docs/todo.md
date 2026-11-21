# Todo

## Consumers left (user, 2026-11-22)

- [1][mid] Move `@leyyo/email-ses` (email-mono) and `@leyyo/sms-aws` (sms-mono) onto the credential fields and resolver of `@leyyo/cloud-aws`; `@leyyo/email-yandex` stays as it is (Postbox is not AWS).
- [2][mid] Move `@leyyo/email-azure` (email-mono) off its own OAuth client-credentials flow (`tenantId`, `clientId`, `clientSecret`, `loginUrl`) onto `bearerOf` of `@leyyo/cloud-azure`.
- [3][mid] Add a `subject` option (domain-wide delegation: the user a service account acts for) to `@leyyo/cloud-gcp`, then move `@leyyo/email-gmail` (email-mono) off its own service-account JWT (`clientEmail`, `privateKey`, `tokenUrl`) onto it.
