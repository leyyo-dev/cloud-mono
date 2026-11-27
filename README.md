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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/cloud-mono

Cloud credentials of the Leyyo platform for Node.js: one config and resolver per cloud (AWS, Azure, Google Cloud) for every driver that calls it

Each package is a config and a resolver of one cloud's credentials, not a provider of an area:
the drivers of the other monorepos (broker, bucket, columnar, document, graphdb, llm, queue,
vector, email, sms, ...) take their credential fields and hand the resolved credentials to their
own SDKs or to the signers of `@leyyo/http-signers`. There is no base package: the clouds share no
code. Importing a package loads no cloud library: each loads its cloud's library on the first
credential read, token or signed request.

Workspaces (each versions on its own):

| Workspace | Folder             | Package              | What it is                                                                              |
| --------- | ------------------ | -------------------- | --------------------------------------------------------------------------------------- |
| aws       | `workspaces/aws`   | `@leyyo/cloud-aws`   | AWS credentials: keys, profile, role, web identity; a SigV4 signer on them              |
| azure     | `workspaces/azure` | `@leyyo/cloud-azure` | Entra ID credentials: secret, certificate, workload and managed identity; bearer tokens |
| gcp       | `workspaces/gcp`   | `@leyyo/cloud-gcp`   | Google Cloud credentials: key or federation JSON, impersonation, ADC; access tokens     |

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
