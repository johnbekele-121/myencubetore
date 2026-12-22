# packages/events

- Transport-agnostic: adapters only move bytes. Ordering, envelope checks and unknown-type handling live in `subscribe.ts`.
- Never put secrets in events. Auth headers come from a `HeaderProvider`; don't log them.
- The local bus protocol in README is a contract with `tools/dev`. Change both together.
- Commands: `pnpm --filter @mye/events typecheck | test`.
