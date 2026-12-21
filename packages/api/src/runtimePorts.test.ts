import { describe, expect, it } from 'vitest';
import { createRuntimePortAllocator } from './runtimePorts.js';

describe('runtime port allocation', () => {
  it('reserves different ports while concurrent availability checks are pending', async () => {
    const checked: number[] = [];
    const allocator = createRuntimePortAllocator(() => false, async (port) => {
      checked.push(port);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return true;
    });

    const ports = await Promise.all([allocator.reserve(), allocator.reserve(), allocator.reserve()]);

    expect(ports).toEqual([30000, 30001, 30002]);
    expect(new Set(checked).size).toBe(3);
  });

  it('releases unavailable ports and selects the next usable port', async () => {
    const allocator = createRuntimePortAllocator(() => false, async (port) => port === 30001);

    await expect(allocator.reserve()).resolves.toBe(30001);
  });

  it('allows a deleted website port to be reserved again', async () => {
    const allocator = createRuntimePortAllocator(() => false, async () => true);
    const first = await allocator.reserve();
    allocator.release(first);

    await expect(allocator.reserve()).resolves.toBe(first);
  });
});
