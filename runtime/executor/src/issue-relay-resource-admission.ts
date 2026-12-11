import { readFileSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';

export type ResourceAdmission = {
  reserveMemoryMiB: number;
  memoryPerJobMiB: number;
  cpuPerJob: number;
  maxLoadPerCpu: number;
};

export type HostResources = { availableMemoryMiB: number; cpus: number; load1: number };
export type ResourceAdmissionStatus = {
  reservedJobs: number;
  blockedBy: 'memory' | 'cpu-slots' | 'cpu-load' | 'metrics-unavailable' | null;
  availableMemoryMiB?: number;
  requiredMemoryMiB?: number;
  cpus?: number;
  load1?: number;
};

export function readHostResources(): HostResources | undefined {
  try {
    // MemAvailable includes reclaimable RAM and excludes swap and unreclaimable cache.
    const available = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (!available) return undefined;
    return { availableMemoryMiB: Math.floor(Number(available[1]) / 1024), cpus: availableParallelism(), load1: loadavg()[0] };
  } catch {
    return undefined;
  }
}

export function assessResourceAdmission(policy: ResourceAdmission, reservedJobs: number, host: HostResources | undefined): ResourceAdmissionStatus {
  if (!host) return { reservedJobs, blockedBy: 'metrics-unavailable' };
  const nextJobs = reservedJobs + 1;
  const requiredMemoryMiB = policy.reserveMemoryMiB + nextJobs * policy.memoryPerJobMiB;
  let blockedBy: ResourceAdmissionStatus['blockedBy'] = null;
  if (host.availableMemoryMiB < requiredMemoryMiB) blockedBy = 'memory';
  else if (nextJobs * policy.cpuPerJob > host.cpus) blockedBy = 'cpu-slots';
  else if (host.load1 >= host.cpus * policy.maxLoadPerCpu) blockedBy = 'cpu-load';
  return { ...host, reservedJobs, requiredMemoryMiB, blockedBy };
}
