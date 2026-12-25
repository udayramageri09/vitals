import os from 'node:os';

/** The hardware and versions that belong with every result. */
export function readMachine() {
  return {
    date: new Date().toISOString(),
    cpu: os.cpus()[0]?.model.trim(),
    cpuThreads: os.cpus().length,
    // On WSL this is what Windows gives to Linux, not all of the RAM.
    memoryGb: round(os.totalmem() / 1024 ** 3),
    os: `${os.type()} ${os.release()}`,
    node: process.version,
  };
}

export function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * The smallest value that at least this percentage of the values don't
 * exceed (nearest rank), so it is always one that was really measured.
 */
export function percentile(values: number[], percent: number): number {
  if (values.length === 0) throw new Error('No values to measure.');
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1)]!;
}

/** Turns a list of same-shaped results into one, with each number's median. */
export function medianOfAll<T extends object>(results: T[]): T {
  const combined = Object.keys(results[0]!).map((key) => {
    const values = results.map((result) => result[key as keyof T]);
    return [
      key,
      typeof values[0] === 'number'
        ? round(median(values as number[]))
        : medianOfAll(values as object[]),
    ];
  });
  return Object.fromEntries(combined) as T;
}
