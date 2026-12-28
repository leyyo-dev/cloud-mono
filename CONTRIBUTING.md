# Contributing

A Leyyo monorepo (the leyyo `mon` rules). Its packages live in `workspaces/<folder>` and share one
version; the root `workspaces` field lists them in build order. The developer tools (bump, commit,
publish, banner, generate) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing
a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry; it is a peer dependency of every package, and a dev
  dependency for its own tests.
- Inside this repository packages resolve to their source through the `@leyyo/cloud-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Every Leyyo monorepo has its own condition, so packages of another one resolve to their `dist/`.

## Code

English, JSDoc on every export, `.ts` extensions in relative imports, `import type`, full
strictness, no `any`, standard TC39 decorators, `@leyyo/core` imported first. FQNs come from each
package's `src/leyyo/namespace.ts` (`FQN.of('X')`, prefix `leyyo.cloud.{cloud}`), made with
`leyyo g fqn leyyo.cloud.{cloud} -w {cloud}` when a package first needs one.

- Every package is `@leyyo/cloud-{cloud}` in `workspaces/{cloud}`, with the cloud ids of the leyyo
  `prv.2.9` rule (`aws`, `azure`, `gcp`). It is a config and a resolver, never a provider (`prv`):
  it registers no area and no connection.
- It never resolves credentials itself: the cloud's own library does (`@aws-sdk/credential-providers`,
  `@azure/identity`, `google-auth-library`), as the package's own dependency, loaded on the first
  read so a driver that never reads credentials never loads it. The library is imported only with
  `import type` and `await import(...)`, never as a value at the top of a module, and never
  re-exported, so a driver that opens on first use (the leyyo `dsr.3.8` rule) loads nothing when
  it imports this package; `[cloud-t29]`, `[cloud-t61]` and `[cloud-t62]` check it.
- Its config fields come as a mixin (`awsCredentials.fieldsOf(Base)`), so a driver's config class
  keeps its own base class and reads the fields under its own prefix.
- Mistakes of the caller are `DeveloperError`s with a key under the package:
  `leyyo.cloud.{cloud}.{mistake}`.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[cloud-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert` and
  `testMatch` / `testTool` of `@leyyo/core/testing`. The cloud's library is mocked
  (`vi.mock`); no test calls a cloud.
- Every package tests its guard in `test/guard.test.ts`.
- Test runs are quiet: test workers write nothing to stdout (`vitest.setup.ts`).

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of
each package it changes and leaves the others as they are. Stage the files (`git add`), then
`leyyo commit "<message>"` raises the build number of the changed packages when needed
(`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook
(`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves
the version of a package that did not change.
