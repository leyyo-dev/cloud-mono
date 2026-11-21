# Todo

## Accounts (2026-11-22)

- [4][acc] Run the credential chains on real accounts, which the tests reach only through the
  clouds' libraries with fakes: AWS profiles, assumed roles and IRSA (web identity) on EKS; Azure
  managed identity and AKS workload identity, and Cosmos DB's data plane with Entra ID; Google
  Cloud impersonation and Gmail's domain-wide delegation (`subject`), with ADC on GKE.
