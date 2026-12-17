#!/bin/bash
set -e
pnpm install --frozen-lockfile
# drizzle-kit push exits 0 even when a statement fails, so check its output too.
push_out=$(pnpm --filter db push 2>&1) || { echo "$push_out"; exit 1; }
echo "$push_out"
node -e 'import("./scripts/dev-sync-push.mjs").then(m => process.exit(m.pushSucceeded(true, process.argv[1]) ? 0 : 1))' "$push_out" \
  || { echo "db push failed (see output above)"; exit 1; }

# Regenerate the API client/zod code from the merged openapi.yaml so parallel
# tasks that both touched the contract don't leave stale generated dirs.
pnpm --filter @workspace/api-spec run codegen

# Warm the incremental-build + vitest caches in the background so the first
# real verify in a fresh environment doesn't pay the cold tsc --build.
# Detached (nohup + &) so it never counts against the post-merge timeout.
nohup bash -c '
  pnpm run typecheck > /tmp/warm-typecheck.log 2>&1
  pnpm --filter @workspace/api-server run test:unit > /tmp/warm-vitest.log 2>&1
' > /dev/null 2>&1 &
