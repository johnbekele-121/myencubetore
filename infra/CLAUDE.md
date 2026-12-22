# infra: AWS CDK v2 (TypeScript)

One stack per service, plus `core`, `edge` and `observability`. Owner subagent: `infra-dev`.

## Commands
```bash
pnpm --filter @mye/infra typecheck
pnpm --filter @mye/infra test          # Template assertions, no snapshots
pnpm --filter @mye/infra synth         # needs built assets (see below)
cargo lambda build -p engine-lambda --release --arm64   # before synth/deploy of EngineStack
```

## Rules
- Everything scales to zero: Lambda, HTTP API, Step Functions, DynamoDB on-demand, AppSync Events. No NAT gateways, no always-on databases.
- All Lambdas are arm64. Runtimes: nodejs22.x, python3.13, provided.al2023 (Rust).
- Least privilege: grant per resource (`table.grantReadWriteData(fn)`), never `*` actions. Only the agents role may `kms:Decrypt` the BYOK key, and only with the `userId` encryption context.
- Cross-stack values pass through typed props (see `lib/types.ts`), not `Fn.importValue` strings.
- Prod-only settings (PITR, retain policies, deletion protection) key off `isProd`.
- Every new resource gets an assertion in `test/stacks.test.ts`.
