/**
 * Runs jobs one at a time, in the order they came. With `max` jobs already in it (the running one
 * counted) a new one is refused with the error `full` makes.
 */
export function serialQueue(max: number, full: () => Error) {
  let chain: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  return {
    depth: () => waiting,
    run<T>(job: () => Promise<T>): Promise<T> {
      if (waiting >= max) return Promise.reject(full());
      waiting++;
      const run = chain.then(job);
      chain = run
        .catch(() => {})
        .finally(() => {
          waiting--;
        });
      return run;
    },
  };
}
