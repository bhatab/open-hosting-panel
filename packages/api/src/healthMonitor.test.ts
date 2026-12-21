import { afterEach, describe, expect, it, vi } from 'vitest';
import { monitorTcpHealth } from './healthMonitor.js';

afterEach(() => vi.useRealTimers());

describe('TCP runtime health monitor', () => {
  it('reports unhealthy after three consecutive failed checks', async () => {
    vi.useFakeTimers();
    const onUnhealthy = vi.fn();
    const stop = monitorTcpHealth({ probe: async () => false, onUnhealthy, intervalMs: 100, failureThreshold: 3 });
    await vi.advanceTimersByTimeAsync(299);
    expect(onUnhealthy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
    stop();
  });

  it('resets the failure count after a successful probe', async () => {
    vi.useFakeTimers();
    const outcomes = [false, false, true, false, false, false];
    const onUnhealthy = vi.fn();
    const probe = vi.fn(async () => outcomes.shift() ?? false);
    monitorTcpHealth({ probe, onUnhealthy, intervalMs: 100, failureThreshold: 3 });
    await vi.advanceTimersByTimeAsync(500);
    expect(onUnhealthy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
  });

  it('ignores an in-flight failed probe after monitoring has stopped', async () => {
    vi.useFakeTimers();
    let finishProbe!: (reachable: boolean) => void;
    const probe = () => new Promise<boolean>((resolve) => { finishProbe = resolve; });
    const onUnhealthy = vi.fn();
    const stop = monitorTcpHealth({ probe, onUnhealthy, intervalMs: 100, failureThreshold: 1 });
    vi.advanceTimersByTime(100);
    stop();
    finishProbe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(onUnhealthy).not.toHaveBeenCalled();
  });
});
