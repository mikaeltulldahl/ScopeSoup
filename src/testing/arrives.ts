// Ordering two requests in a test: the second is sent once the first is seen to have arrived, not after a time that an overloaded
// machine may need longer than.

/** Long enough for an overloaded machine; only a test that fails waits for it. */
const LIMIT_MS = 30_000;

/** `signal` as it comes, or a failure that names `what` when it does not come in time: the test fails instead of hanging. */
export async function arrives<T>(what: string, signal: Promise<T>, limitMs = LIMIT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: not within ${limitMs} ms`)), limitMs)));
  try {
    return await Promise.race([signal, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A thing a test waits for, and the call that says it happened. */
export function signal(): { came: Promise<void>; come: () => void } {
  let come = (): void => {};
  const came = new Promise<void>((resolve) => (come = resolve));
  return { came, come };
}
