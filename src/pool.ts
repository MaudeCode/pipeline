/**
 * Run `fn` across `items` with at most `limit` concurrent workers.
 * Returning `false` from `fn` stops workers from starting further items.
 */
export async function runPool<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<boolean | void>,
): Promise<void> {
  if (!items.length) return;
  let index = 0;
  let stopped = false;
  let hasError = false;
  let firstError: unknown;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (!stopped) {
        const i = index++;
        if (i >= items.length) return;
        try {
          if ((await fn(items[i]!)) === false) stopped = true;
        } catch (err) {
          stopped = true;
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }
    }),
  );
  if (hasError) throw firstError;
}
