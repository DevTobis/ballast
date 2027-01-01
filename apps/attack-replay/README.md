# Attack replay page

A static page that steps through `proofs/attack-replay.json`, the recorded price attack described in
[`FULL_ORBIT.md`](../../FULL_ORBIT.md). It computes no outcomes: every figure is what the chain reported after that step.

```bash
pnpm --filter @ballast/attack-replay dev      # http://localhost:5174
pnpm --filter @ballast/attack-replay test
pnpm --filter @ballast/attack-replay build    # dist/, for any static host, from any folder
```

The colours and type follow the console's (`apps/console/src/index.css`).
