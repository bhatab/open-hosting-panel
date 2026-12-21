export function createRuntimePortAllocator(isStored: (port: number) => boolean, isAvailable: (port: number) => Promise<boolean>) {
  const reservations = new Set<number>();
  return {
    reserve: async function reserveRuntimePort() {
      for (let port = 30000; port <= 60999; port += 1) {
        if (reservations.has(port) || isStored(port)) continue;
        reservations.add(port);
        try {
          if (await isAvailable(port)) return port;
        } catch (error) {
          reservations.delete(port);
          throw error;
        }
        reservations.delete(port);
      }
      throw new Error('No application ports are available');
    },
    release(port: number) { reservations.delete(port); },
  };
}
