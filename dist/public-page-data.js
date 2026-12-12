// Each page gets one wait for all its public reads, including dependent reads and response bodies.
// Leave freshness and availability to the same renderers that handle an ordinary network failure.
import {startupDeadline} from '../web/startup-deadline.ts';

const json = response => response.ok ? response.json() : null;

export function pageReader() {
  const until = performance.now() + 20_000;
  return async (url, options = {cache: 'no-store'}, read = json) => {
    const remaining = Math.ceil(until - performance.now());
    if (remaining <= 0) return null;
    try {
      return await startupDeadline(async signal => read(await fetch(url, {...options, signal})), remaining);
    } catch {
      return null;
    }
  };
}
