import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import * as boot from '../src/daemon/boot-identity.js';
import { runDaemonHost } from '../src/daemon/host.js';
import { singletonFixture } from './helpers/singleton.js';
import { ensureDistBuilt } from './helpers/dist.js';
import { budget } from './helpers/timing.js';

const supported = process.platform === 'linux' || process.platform === 'darwin';
const current = { platform: 'linux', host: 'a'.repeat(64), id: randomUUID() } as const;
const prior = { ...current, id: randomUUID() };

it('repairs damaged metadata from an authenticated live daemon but refuses it after exit', async () => {
  const f = await singletonFixture();
  try {
    await fs.writeFile(f.paths.metadataPath, '{');
    await f.client().ensureDaemon();
    expect(JSON.parse(await fs.readFile(f.paths.metadataPath, 'utf8')).generation).toBe(f.host.status().generation);
    await f.host.close();
    await fs.writeFile(f.paths.metadataPath, '{');
    await expect(f.client().ensureDaemon()).rejects.toThrow('Cannot confirm a reboot');
    expect(await fs.readFile(f.paths.metadataPath, 'utf8')).toBe('{');
  } finally {
    await f.close();
  }
});

it('distinguishes cloned Linux VMs, requires local storage and rejects overmounted boot IDs', async () => {
  let product: string = randomUUID();
  const stats = await fs.statfs(process.cwd());
  stats.type = 0x6969;
  let address = '02:00:00:00:00:01';
  const proc = '32 1 0:24 / /proc rw - proc proc rw\n33 32 0:24 /sys /proc/sys ro - proc proc rw';
  let mounts = proc;
  try {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.spyOn(fs, 'statfs').mockResolvedValue(stats);
    vi.spyOn(fs, 'readdir').mockResolvedValue(['eth0', 'bridge'] as never);
    vi.spyOn(fs, 'realpath').mockImplementation(async (file) =>
      file === '/sys/class/net/eth0' ? '/sys/devices/pci/eth0' : '/sys/devices/virtual/bridge'
    );
    vi.spyOn(fs, 'readFile').mockImplementation(async (file) => {
      if (file === '/proc/self/mountinfo') return mounts;
      if (file === '/sys/class/dmi/id/product_uuid' && product) return product;
      if (file === '/sys/devices/pci/eth0/addr_assign_type') return '0';
      if (file === '/sys/devices/pci/eth0/address') return address;
      if (file === '/etc/machine-id') return 'a'.repeat(32);
      if (file === '/proc/sys/kernel/random/boot_id') return current.id;
      throw new Error('Unexpected file');
    });
    vi.spyOn(fs, 'readlink').mockResolvedValue('pid:[4026531836]');
    expect(await boot.readBootIdentity('/fixture/user.json')).toBeUndefined();
    stats.type = 0xef53;
    const first = await boot.readBootIdentity('/fixture/user.json');
    expect(first?.id).toBe(current.id);
    const original = product;
    product = randomUUID();
    const clone = await boot.readBootIdentity('/fixture/user.json');
    expect(clone?.host).toBeDefined();
    expect(clone?.host).not.toBe(first?.host);
    stats.type = 0x6969;
    product = '';
    expect(await boot.readBootIdentity('/fixture/user.json')).toBeUndefined();
    stats.type = 0xef53;
    const user = await boot.readBootIdentity('/fixture/user.json');
    expect(user?.id).toBe(current.id);
    address = '02:00:00:00:00:02';
    expect((await boot.readBootIdentity('/fixture/user.json'))?.host).not.toBe(user?.host);
    product = original;
    mounts = proc + '\n34 33 0:25 /uuid /proc/sys/kernel/random/boot_id ro - tmpfs tmpfs rw';
    expect(await boot.readBootIdentity('/fixture/user.json')).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
  }
});

it('blocks a macOS daemon directory on a different filesystem type from the local system volume', async () => {
  const local = await fs.statfs(process.cwd());
  const remote = await fs.statfs(process.cwd());
  remote.type = local.type + 1;
  try {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(fs, 'statfs').mockResolvedValueOnce(remote).mockResolvedValueOnce(local);
    expect(await boot.readBootIdentity('/fixture/user.json')).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
  }
});

it.each([
  ['same boot', current, current],
  ['foreign host or PID namespace', { ...prior, host: 'b'.repeat(64) }, current],
  ['missing host', { ...prior, host: undefined }, current],
  ['missing boot UUID', { ...prior, id: undefined }, current],
  ['malformed UUID', { ...prior, id: 'bad' }, current],
  ['legacy metadata', undefined, current],
  ['unreadable current identity', prior, undefined],
] as const)('blocks replacement with %s and preserves the record', async (_label, recorded, observed) => {
  const f = await singletonFixture();
  const record = JSON.stringify({ ...f.host.status(), pid: 2147483647, startedAt: 1, bootIdentity: recorded });
  const reader = vi.spyOn(boot, 'readBootIdentity').mockResolvedValue(observed);
  try {
    await f.host.close();
    await fs.writeFile(f.paths.metadataPath, record, { mode: 0o600 });
    await expect(f.client().ensureDaemon()).rejects.toThrow('Cannot confirm a reboot');
    await expect(runDaemonHost({ ...f.paths, configPath: '' })).rejects.toThrow('Cannot confirm a reboot');
    expect(await fs.readFile(f.paths.metadataPath, 'utf8')).toBe(record);
  } finally {
    reader.mockRestore();
    await f.close();
  }
});

it.skipIf(!supported)('replaces prior-boot metadata with a missing socket even when the PID was reused', async () => {
  const f = await singletonFixture();
  const reader = vi.spyOn(boot, 'readBootIdentity').mockResolvedValue(current);
  try {
    const saved = f.host.status();
    await f.host.close();
    await fs.writeFile(f.paths.metadataPath, JSON.stringify({ ...saved, bootIdentity: prior }), { mode: 0o600 });
    const hosts = await Promise.all([
      runDaemonHost({ ...f.paths, configPath: '' }),
      runDaemonHost({ ...f.paths, configPath: '' }),
    ]);
    try {
      const live = await f.client().status();
      expect(live?.generation).not.toBe(saved.generation);
      expect(live?.bootIdentity).toEqual(current);
      expect(hosts.filter((host) => host.status().generation === live?.generation)).toHaveLength(1);
    } finally {
      await Promise.all(hosts.map((host) => host.close()));
    }
  } finally {
    reader.mockRestore();
    await f.close();
  }
});

it.skipIf(supported)('does not authorize recovery on unsupported hosts', async () => {
  expect(await boot.readBootIdentity('/fixture/user.json')).toBeUndefined();
});

it.skipIf(!supported)('does not remove a listener even with prior-boot metadata', async () => {
  const f = await singletonFixture();
  const listener = net.createServer((socket) => socket.end());
  try {
    const saved = f.host.status();
    await f.host.close();
    const record = JSON.stringify({ ...saved, bootIdentity: { ...saved.bootIdentity, id: randomUUID() } });
    await fs.writeFile(f.paths.metadataPath, record, { mode: 0o600 });
    listener.listen(f.paths.socketPath);
    await once(listener, 'listening');
    const inode = (await fs.lstat(f.paths.socketPath)).ino;
    await expect(runDaemonHost({ ...f.paths, configPath: '' })).rejects.toThrow();
    expect((await fs.lstat(f.paths.socketPath)).ino).toBe(inode);
    expect(await fs.readFile(f.paths.metadataPath, 'utf8')).toBe(record);
  } finally {
    listener.close();
    await f.close();
  }
});

it.skipIf(!supported)(
  'recovers after a simulated reboot with a reused PID and one dispatch per concurrent CLI call',
  async ({ skip }) => {
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    await ensureDistBuilt(cli);
    const f = await singletonFixture();
    const config = path.join(f.root, 'config.json');
    const call = () =>
      promisify(execFile)(process.execPath, [cli, '--config', config, 'call', 'fixture.delayed'], {
        timeout: budget(45_000),
      });
    try {
      const saved = f.host.status();
      if (!saved.bootIdentity) skip('The fixture lacks a readable local boot or machine identity.');
      expect(saved.bootIdentity?.platform).toBe(process.platform);
      expect(saved.bootIdentity?.host).toMatch(/^[a-f0-9]{64}$/);
      const staleSocket = path.join(f.root, 'abandoned.sock');
      await fs.rename(f.paths.socketPath, staleSocket);
      await f.host.close();
      await fs.rename(staleSocket, f.paths.socketPath);
      await fs.writeFile(
        config,
        JSON.stringify({
          imports: [],
          mcpServers: {
            fixture: { command: process.execPath, args: [path.join(f.root, 'fixture.mjs')], lifecycle: 'keep-alive' },
          },
        })
      );
      const stale = { ...saved, pid: process.pid, bootIdentity: { ...saved.bootIdentity, id: randomUUID() } };
      await fs.writeFile(f.paths.metadataPath, JSON.stringify(stale), { mode: 0o600 });
      await Promise.all([call(), call()]);
      const live = await f.client().status();
      expect(live?.generation).not.toBe(saved.generation);
      expect(live?.bootIdentity).toEqual(saved.bootIdentity);
      expect(JSON.parse(await fs.readFile(f.paths.metadataPath, 'utf8')).generation).toBe(live?.generation);
      expect((await fs.readFile(path.join(f.root, 'instances'), 'utf8')).trim().split('\n')).toHaveLength(1);
      expect(await fs.readFile(path.join(f.root, 'effects'), 'utf8')).toBe('once\nonce\n');
    } finally {
      await f
        .client()
        .stop()
        .finally(() => f.close());
    }
  },
  budget(60_000)
);
