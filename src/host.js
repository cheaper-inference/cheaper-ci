import os from 'node:os';
import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const mib = 1024 * 1024;

async function userIdleSeconds() {
  // No shell, user-supplied commands, input events or retained registry output.
  const env = { PATH: '/usr/bin:/bin' };
  for (const key of ['DISPLAY', 'XAUTHORITY', 'HOME']) if (process.env[key]) env[key] = process.env[key];
  const options = { env, timeout: 1500, maxBuffer: 64 * 1024, windowsHide: true };
  try {
    if (process.platform === 'darwin') {
      const args = ['-r', '-c', 'IOHIDSystem', '-d', '1', '-k', 'HIDIdleTime'];
      const { stdout } = await execute('/usr/sbin/ioreg', args, options);
      const clocks = [...stdout.matchAll(/"HIDIdleTime"\s*=\s*(\d+)\s*$/gm)];
      if (clocks.length) return Math.floor(Math.min(...clocks.map((m) => Number(m[1]))) / 1e9);
    }
    // XWayland and WSLg cannot attest to activity outside their own display.
    const { DISPLAY, WAYLAND_DISPLAY, XDG_SESSION_TYPE, WSL_DISTRO_NAME, WSL_INTEROP } = process.env;
    if (
      process.platform === 'linux' &&
      /^:\d+(?:\.\d+)?$/.test(DISPLAY) &&
      !WAYLAND_DISPLAY &&
      (!XDG_SESSION_TYPE || XDG_SESSION_TYPE === 'x11') &&
      !WSL_DISTRO_NAME &&
      !WSL_INTEROP &&
      !/microsoft/i.test(os.release())
    ) {
      const { stdout } = await execute('/usr/bin/xprintidle', [], options);
      if (/^\d+$/.test(stdout.trim())) return Math.floor(Number(stdout) / 1000);
    }
  } catch {
    // No idle clock, permission denied or timed out. A required idle check must block.
  }
  return null;
}

/** Read available resources on the filesystem used for runner workspaces. All MB values are MiB. */
export async function probeHost({ directory = process.cwd() } = {}) {
  const [disk, idleSeconds] = await Promise.all([
    statfs(directory, { bigint: true }).catch(() => null),
    userIdleSeconds(),
  ]);
  const total = Math.min(os.totalmem(), process.constrainedMemory() || Infinity);
  const free = Math.min(total, os.freemem(), process.availableMemory());
  return {
    os: process.platform,
    arch: process.arch,
    cpus: os.availableParallelism(),
    totalMemoryMb: Math.floor(total / mib),
    freeMemoryMb: Math.floor(free / mib),
    freeDiskMb: disk ? Number((disk.bavail * disk.bsize) / BigInt(mib)) : null,
    // Windows reports a synthetic zero for loadavg. WSL reports real Linux data.
    load: process.platform === 'win32' ? null : os.loadavg()[0],
    idleSeconds: Number.isSafeInteger(idleSeconds) ? idleSeconds : null,
  };
}

const defaults = {
  maxSlots: 6,
  cpuPerSlot: 2,
  memoryMbPerSlot: 4096,
  diskMbPerSlot: 10240,
  reserveCpus: 1,
  reserveMemoryMb: 2048,
  reserveDiskMb: 5120,
  activeSlots: 0,
  idleSeconds: 0,
};

/** slots is the pool ceiling. Only available additional jobs may start at this instant. */
export function sizeHost(host, options = {}) {
  const config = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (options[key] !== undefined) config[key] = options[key];
    const minimum = key.endsWith('PerSlot') ? 1 : 0;
    if (!Number.isSafeInteger(config[key]) || config[key] < minimum) {
      throw new Error(`${key} must be an integer of at least ${minimum}`);
    }
  }
  const { activeSlots, maxSlots, cpuPerSlot, memoryMbPerSlot, diskMbPerSlot } = config;
  const { reserveCpus, reserveMemoryMb, reserveDiskMb, idleSeconds } = config;
  for (const key of ['cpus', 'totalMemoryMb', 'freeMemoryMb', 'freeDiskMb', 'load']) {
    if (!Number.isFinite(host?.[key]) || host[key] < 0) {
      return { slots: 0, available: 0, activeSlots, reason: `Missing or invalid host measurement: ${key}` };
    }
  }

  const fit = (amount, reserve, unit) => Math.max(0, Math.floor((amount - reserve) / unit));
  const limits = {
    configured: maxSlots,
    cpu: fit(host.cpus, reserveCpus, cpuPerSlot),
    memory: fit(host.totalMemoryMb, reserveMemoryMb, memoryMbPerSlot),
    disk: fit(host.freeDiskMb, reserveDiskMb, diskMbPerSlot),
  };
  const slots = Math.min(...Object.values(limits));
  // Load and free RAM already reflect running jobs. Check live headroom separately
  // from booked slots so the same busy worker is not subtracted twice.
  const headroom = {
    unbooked: Math.max(0, slots - activeSlots),
    cpu: fit(host.cpus - host.load, reserveCpus, cpuPerSlot),
    memory: fit(host.freeMemoryMb, reserveMemoryMb, memoryMbPerSlot),
  };
  const capacity = Math.min(...Object.values(headroom));
  let reason = null;
  if (idleSeconds && (!Number.isFinite(host.idleSeconds) || host.idleSeconds < 0))
    reason = 'User idle time is unavailable';
  else if (idleSeconds && host.idleSeconds < idleSeconds) reason = 'Recent user activity';
  else if (!maxSlots) reason = 'Local slots disabled';
  else if (!limits.cpu) reason = 'Insufficient CPUs';
  else if (!limits.memory) reason = 'Insufficient total memory';
  else if (!limits.disk) reason = 'Insufficient free disk space';
  else if (!headroom.unbooked) reason = 'All local slots busy';
  else if (!headroom.cpu) reason = 'High CPU load';
  else if (!headroom.memory) reason = 'Insufficient free memory';
  return { slots, available: reason ? 0 : capacity, activeSlots, reason, limits, headroom };
}
