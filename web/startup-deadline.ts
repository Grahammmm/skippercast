/** A deadline includes headers AND body; abort-ignoring adapters cannot hold the caller. */
export function startupDeadline<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const abort = () => controller.abort(parent?.reason ?? Error('Startup deadline'));
  const failed = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {once: true});
  });
  timer = setTimeout(abort, timeoutMs);
  parent?.addEventListener('abort', abort, {once: true});
  if (parent?.aborted) abort();
  const task = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return work(controller.signal); });
  return Promise.race([task, failed]).finally(() => {
    clearTimeout(timer); parent?.removeEventListener('abort', abort);
  });
}
