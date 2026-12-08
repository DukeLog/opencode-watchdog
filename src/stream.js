// @ts-check
// The event stream of the server, followed for as long as the plugin instance lives.

/**
 * The part of the plugin context this module uses. E: what an event is.
 * @template E
 * @typedef {{ event: { subscribe(input: { types: readonly string[], signal: AbortSignal }): AsyncIterable<E> } }} EventSource
 */

/**
 * Resolves after ms, or as soon as the signal aborts. Leaves no listener behind.
 * @param {number} ms
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Feeds events of the given types to onEvent until the signal aborts. A stream that ends or fails is
 * opened again: commands started while it is down go unseen, so the first retry comes quickly.
 * @template E
 * @param {EventSource<E>} ctx
 * @param {readonly string[]} types
 * @param {AbortSignal} signal
 * @param {(event: E) => void} onEvent
 * @param {(error: unknown) => void} onError
 * @param {{ firstDelay?: number, maxDelay?: number }} [delays]
 */
export async function follow(ctx, types, signal, onEvent, onError, { firstDelay = 1000, maxDelay = 30_000 } = {}) {
  let delay = firstDelay;
  while (!signal.aborted) {
    try {
      for await (const event of ctx.event.subscribe({ types, signal })) {
        delay = firstDelay;
        onEvent(event);
      }
    } catch (error) {
      if (signal.aborted) return;
      onError(error);
    }
    if (signal.aborted) return;
    await sleep(delay, signal);
    delay = Math.min(delay * 2, maxDelay);
  }
}
