/**
 * Deterministically partitions a route list into balanced shards without dropping
 * or duplicating any route.
 */
export function partitionRoutesIntoShards<T>(
  routes: readonly T[],
  shardCount: number,
): T[][] {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`Invalid shardCount: ${shardCount}`);
  }
  const shards: T[][] = Array.from({ length: shardCount }, () => []);
  routes.forEach((route, index) => {
    shards[index % shardCount]!.push(route);
  });
  return shards;
}

/**
 * Runs an async worker over `items` with bounded concurrency, propagating the
 * first failure after all active workers finish their current item cleanly.
 */
export async function runBoundedRouteSweep<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, workerIndex: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.max(
    1,
    Math.min(Math.floor(concurrency), items.length),
  );
  let cursor = 0;
  let firstError: unknown = null;
  let failed = false;

  const runWorker = async (workerIndex: number) => {
    while (!failed) {
      const nextIndex = cursor;
      cursor += 1;
      if (nextIndex >= items.length) return;
      try {
        await worker(items[nextIndex]!, workerIndex);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, (_, workerIndex) =>
      runWorker(workerIndex),
    ),
  );
  if (failed) {
    throw firstError;
  }
}
