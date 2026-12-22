import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import { DAEMON_PROTOCOL_VERSION, type StatusResult } from './protocol.js';

const exec = promisify(execFile);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const nil = '00000000-0000-0000-0000-000000000000';

export interface BootIdentity {
  readonly platform: 'linux' | 'darwin';
  readonly host: string;
  readonly id: string;
}

export const unverifiedRetirement =
  'Previous daemon retirement is unverified. Cannot confirm a reboot on this host. Verify that the daemon and its transports have stopped before moving user.json and user.sock aside.';

const linuxBootId = '/proc/sys/kernel/random/boot_id';

function kernelBootIdMounted(mountInfo: string): boolean {
  let proc = false;
  for (const line of mountInfo.trim().split('\n')) {
    const fields = line.split(' ');
    const root = fields[3];
    const mount = fields[4];
    if (!mount || mount === linuxBootId) return false;
    if (!linuxBootId.startsWith(`${mount}/`)) continue;
    if (line.split(' - ')[1]?.split(' ')[0] !== 'proc' || root !== (mount.slice(5) || '/')) return false;
    if (mount === '/proc') proc = true;
  }
  return proc;
}

async function linuxMachineIdentity(directory: string): Promise<string | undefined> {
  const local = [0xef53, 0x9123683e, 0x58465342, 0x01021994, 0x2fc12fc1, 0xf2f52010]; // ext, btrfs, XFS, tmpfs, ZFS, F2FS
  if (!local.includes((await fs.statfs(directory)).type)) return undefined;
  const product = await fs.readFile('/sys/class/dmi/id/product_uuid', 'utf8').catch(() => undefined);
  if (product !== undefined) {
    const id = product.trim().toLowerCase();
    return uuid.test(id) && id !== nil && id !== 'ffffffff-ffff-ffff-ffff-ffffffffffff' ? id : undefined;
  }

  // DMI is usually root-only. Exclude transient bridges and randomized addresses.
  const addresses = [];
  for (const name of await fs.readdir('/sys/class/net')) {
    const device = await fs.realpath(`/sys/class/net/${name}`);
    if (device.startsWith('/sys/devices/virtual/')) continue;
    if ((await fs.readFile(`${device}/addr_assign_type`, 'utf8')).trim() !== '0') continue;
    const mac = (await fs.readFile(`${device}/address`, 'utf8')).trim();
    if (/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) && mac !== '00:00:00:00:00:00') addresses.push(mac);
  }
  return addresses.length ? addresses.toSorted().join(',') : undefined;
}

export async function readBootIdentity(metadataPath: string): Promise<BootIdentity | undefined> {
  try {
    const platform = process.platform;
    const directory = path.dirname(metadataPath);
    let boot: string;
    let machine: string;
    if (platform === 'linux') {
      if (!kernelBootIdMounted(await fs.readFile('/proc/self/mountinfo', 'utf8'))) return undefined;
      boot = await fs.readFile(linuxBootId, 'utf8');
      const machineId = (await fs.readFile('/etc/machine-id', 'utf8')).trim();
      if (!/^[a-f0-9]{32}$/.test(machineId) || /^0+$/.test(machineId)) return undefined;
      const product = await linuxMachineIdentity(directory);
      if (!product) return undefined;
      const namespace = await fs.readlink('/proc/self/ns/pid');
      if (!/^pid:\[\d+\]$/.test(namespace)) return undefined;
      machine = `${machineId}:${product}:${namespace}`;
    } else if (platform === 'darwin') {
      const type = (await fs.statfs(directory)).type;
      if (!type || type !== (await fs.statfs('/')).type) return undefined;
      const options = { timeout: 5000, maxBuffer: 64 * 1024, encoding: 'utf8' } as const;
      boot = (await exec('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], options)).stdout;
      const { stdout } = await exec('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], options);
      machine = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout)?.[1]?.toLowerCase() ?? '';
      if (!uuid.test(machine) || machine === nil) return undefined;
    } else return undefined;
    const id = boot.trim().toLowerCase();
    if (!uuid.test(id) || id === nil) return undefined;
    const host = createHash('sha256').update(`mcporter-daemon:${platform}:${machine}`).digest('hex');
    return { platform, host, id };
  } catch {
    return undefined;
  }
}

export function isPreviousBoot(
  metadata: StatusResult | null,
  socketPath: string,
  current: BootIdentity | undefined
): boolean {
  const previous = metadata?.bootIdentity;
  return Boolean(
    current &&
    metadata &&
    metadata.socketPath === socketPath &&
    metadata.protocolVersion === DAEMON_PROTOCOL_VERSION &&
    Number.isSafeInteger(metadata.pid) &&
    metadata.pid > 0 &&
    previous?.platform === current.platform &&
    previous.host === current.host &&
    typeof previous.id === 'string' &&
    uuid.test(previous.id) &&
    previous.id !== nil &&
    previous.id !== current.id
  );
}

export async function checkRecoveryFile(file: string, kind: 'metadata' | 'socket'): Promise<void> {
  const info = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!info && kind === 'socket') return;
  if (
    !info ||
    info.uid !== process.getuid?.() ||
    info.nlink !== 1 ||
    (kind === 'socket' ? !info.isSocket() : !info.isFile() || (info.mode & 0o022) !== 0)
  )
    throw new Error('Unsafe daemon recovery artifact. No state was cleared.');
}
