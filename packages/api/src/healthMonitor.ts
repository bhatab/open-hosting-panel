export function monitorTcpHealth(options: {
  probe: () => Promise<boolean>;
  onUnhealthy: () => void;
  intervalMs?: number;
  failureThreshold?: number;
}) {
  const intervalMs = options.intervalMs ?? 5_000;
  const failureThreshold = options.failureThreshold ?? 3;
  let consecutiveFailures = 0;
  let checking = false;
  let stopped = false;
  const timer = setInterval(async () => {
    if (stopped || checking) return;
    checking = true;
    try {
      const reachable = await options.probe();
      if (stopped) return;
      if (reachable) {
        consecutiveFailures = 0;
      } else {
        consecutiveFailures += 1;
        if (consecutiveFailures >= failureThreshold) {
          stop();
          options.onUnhealthy();
        }
      }
    } catch {
      if (stopped) return;
      consecutiveFailures += 1;
      if (consecutiveFailures >= failureThreshold) {
        stop();
        options.onUnhealthy();
      }
    } finally {
      checking = false;
    }
  }, intervalMs);
  timer.unref();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  return stop;
}
