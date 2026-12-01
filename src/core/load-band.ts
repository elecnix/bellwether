// This machine's load band, for a decision that starts work here, such as a
// resume on request (docs/load.md, "A reading and a band"). A reading holds
// what the machine reported at one moment, and the band is the worst band
// among the signals it could read. A signal the machine cannot read has no
// band and is left out rather than counted as normal. One reading decides one
// act, so the entry thresholds apply; the release below them keeps a stream
// of samples from flapping, which a single decision does not have.
import fs from 'node:fs';
import os from 'node:os';

export type Band = 'normal' | 'elevated' | 'high';

export interface Reading {
  at: string;
  /** The 1-minute load average divided by the logical processors. */
  load?: number;
  /** Memory in use, `(total − available) ÷ total`. */
  memory?: number;
  /** Swap in use, `used ÷ total`. */
  swap?: number;
  /** The share of the last 10 s some task waited on I/O. */
  io?: number;
}

const ENTRY: Record<'load' | 'memory' | 'swap' | 'io', [number, number]> = {
  load: [1.0, 1.5],
  memory: [0.8, 0.95],
  swap: [0.5, 0.75],
  io: [0.2, 0.4],
};

const ORDER: Band[] = ['normal', 'elevated', 'high'];

/** The band of one reading, and the signals that put it there. */
export function bandOf(reading: Reading): { band: Band; because: string[] } {
  let band: Band = 'normal';
  const because: string[] = [];
  for (const signal of ['load', 'memory', 'swap', 'io'] as const) {
    const value = reading[signal];
    if (value === undefined) continue;
    const [elevated, high] = ENTRY[signal];
    const here: Band = value >= high ? 'high' : value >= elevated ? 'elevated' : 'normal';
    if (here !== 'normal') because.push(`${signal} ${signal === 'load' ? value.toFixed(2) : `${Math.round(value * 100)}%`}`);
    if (ORDER.indexOf(here) > ORDER.indexOf(band)) band = here;
  }
  return { band, because };
}

function meminfo(text: string, key: string): number | undefined {
  const match = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text);
  return match ? Number(match[1]) : undefined;
}

/** What this machine reports now. Linux gives all four signals, and another system gives load and memory. */
export function readLocal(now = Date.now()): Reading {
  const processors = Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
  const reading: Reading = { at: new Date(now).toISOString(), load: (os.loadavg()[0] ?? 0) / processors };
  let info: string | undefined;
  try {
    info = fs.readFileSync('/proc/meminfo', 'utf8');
  } catch {
    info = undefined;
  }
  if (info) {
    const total = meminfo(info, 'MemTotal');
    const available = meminfo(info, 'MemAvailable');
    if (total && available !== undefined) reading.memory = (total - available) / total;
    const swapTotal = meminfo(info, 'SwapTotal');
    const swapFree = meminfo(info, 'SwapFree');
    if (swapTotal && swapFree !== undefined) reading.swap = (swapTotal - swapFree) / swapTotal;
  } else reading.memory = (os.totalmem() - os.freemem()) / os.totalmem();
  try {
    const pressure = /some avg10=([\d.]+)/.exec(fs.readFileSync('/proc/pressure/io', 'utf8'));
    if (pressure) reading.io = Number(pressure[1]) / 100;
  } catch {
    // No pressure stall information on this kernel, so I/O has no band here.
  }
  return reading;
}
