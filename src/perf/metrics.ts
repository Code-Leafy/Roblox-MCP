// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Dependency-free, opt-in perf metrics. Erasable TS only (no enums /
// namespaces / parameter properties) so Node --experimental-strip-types
// and tsc both accept it. Nothing here is wired into the bridge; callers
// opt in by constructing a Registry and observing on their hot paths.

export interface HistogramSnapshot {
  count: number;
  total: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

export interface RegistrySnapshot {
  counters: Record<string, number>;
  histograms: Record<string, HistogramSnapshot>;
}

export const DEFAULT_HISTOGRAM_CAP = 4096;

// Nearest-rank quantile on a sorted (ascending) array. p in [0,100].
// Empty array -> 0 (JSON-safe numeric, documented contract).
function quantile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.min(100, Math.max(0, p));
  const rank = Math.ceil((clamped / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx] as number;
}

export class Counter {
  name: string;
  private current: number;
  constructor(name: string) {
    this.name = name;
    this.current = 0;
  }
  inc(by: number = 1): number {
    if (Number.isFinite(by)) this.current += by;
    return this.current;
  }
  add(by: number): number {
    return this.inc(by);
  }
  get value(): number {
    return this.current;
  }
  snapshot(): number {
    return this.current;
  }
  reset(): void {
    this.current = 0;
  }
  toJSON(): number {
    return this.current;
  }
}

export class Histogram {
  name: string;
  cap: number;
  private samples: number[];
  private cursor: number;
  private totalCount: number;
  constructor(name: string, cap: number = DEFAULT_HISTOGRAM_CAP) {
    this.name = name;
    this.cap = cap > 0 ? Math.floor(cap) : DEFAULT_HISTOGRAM_CAP;
    this.samples = [];
    this.cursor = 0;
    this.totalCount = 0;
  }
  observe(value: number): void {
    if (!Number.isFinite(value)) return;
    this.totalCount += 1;
    if (this.samples.length < this.cap) {
      this.samples.push(value);
    } else {
      // Ring overwrite of the oldest slot: bounded memory, deterministic.
      this.samples[this.cursor] = value;
      this.cursor = (this.cursor + 1) % this.cap;
    }
  }
  // Alias matching common histogram vocabulary.
  record(value: number): void {
    this.observe(value);
  }
  get count(): number {
    return this.samples.length;
  }
  get total(): number {
    return this.totalCount;
  }
  snapshot(): HistogramSnapshot {
    const n = this.samples.length;
    if (n === 0) {
      return { count: 0, total: this.totalCount, min: 0, p50: 0, p95: 0, max: 0, mean: 0 };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    let sum = 0;
    for (const v of sorted) sum += v;
    return {
      count: n,
      total: this.totalCount,
      min: sorted[0] as number,
      p50: quantile(sorted, 50),
      p95: quantile(sorted, 95),
      max: sorted[n - 1] as number,
      mean: sum / n,
    };
  }
  reset(): void {
    this.samples = [];
    this.cursor = 0;
    this.totalCount = 0;
  }
  toJSON(): HistogramSnapshot {
    return this.snapshot();
  }
}

export class Registry {
  private counters: Map<string, Counter>;
  private histograms: Map<string, Histogram>;
  constructor() {
    this.counters = new Map<string, Counter>();
    this.histograms = new Map<string, Histogram>();
  }
  counter(name: string): Counter {
    let c = this.counters.get(name);
    if (!c) {
      c = new Counter(name);
      this.counters.set(name, c);
    }
    return c;
  }
  histogram(name: string, cap: number = DEFAULT_HISTOGRAM_CAP): Histogram {
    let h = this.histograms.get(name);
    if (!h) {
      h = new Histogram(name, cap);
      this.histograms.set(name, h);
    }
    return h;
  }
  snapshot(): RegistrySnapshot {
    const counters: Record<string, number> = {};
    for (const [name, c] of this.counters) counters[name] = c.snapshot();
    const histograms: Record<string, HistogramSnapshot> = {};
    for (const [name, h] of this.histograms) histograms[name] = h.snapshot();
    return { counters, histograms };
  }
  reset(): void {
    this.counters.clear();
    this.histograms.clear();
  }
  toJSON(): RegistrySnapshot {
    return this.snapshot();
  }
}

export default Registry;
