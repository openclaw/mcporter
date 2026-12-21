import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { MAX_DAEMON_PAYLOAD_BYTES } from '../src/daemon/protocol.js';
import { SocketFrames } from '../src/daemon/socket-rpc.js';

describe('daemon socket framing', () => {
  it('finishes a fragmented frame, reads queued frames and keeps the next prefix', async () => {
    const socket = new net.Socket();
    const frames = new SocketFrames(socket);
    const first = frames.read();
    socket.emit('data', '{"value":"');
    socket.emit('data', '🌲\\n');
    socket.emit('data', '雪"}\n1\nfalse\n{"last":');
    await expect(first).resolves.toEqual({ value: '🌲\n雪' });
    await expect(frames.read()).resolves.toBe(1);
    await expect(frames.read()).resolves.toBe(false);
    const last = frames.read();
    socket.emit('data', 'true}');
    socket.emit('data', '\n');
    socket.emit('end');
    await expect(last).resolves.toEqual({ last: true });
    await expect(frames.read()).rejects.toMatchObject({ code: 'ECONNRESET' });
  });

  it('keeps a frame intact across thousands of tiny reads after another frame', async () => {
    const socket = new net.Socket();
    const frames = new SocketFrames(socket);
    const value = 'abcdefghij'.repeat(300);
    socket.emit('data', '0\n"prefix:');
    for (const character of value) socket.emit('data', character);
    socket.emit('data', '"\n');
    socket.emit('end');
    await expect(frames.read()).resolves.toBe(0);
    await expect(frames.read()).resolves.toBe('prefix:' + value);
  });

  it('enforces the byte limit before an unfinished frame receives a newline', async () => {
    const socket = new net.Socket();
    const frames = new SocketFrames(socket);
    const pending = frames.read();
    socket.emit('data', 'é'.repeat(MAX_DAEMON_PAYLOAD_BYTES));
    expect(socket.destroyed).toBe(false);
    socket.emit('data', 'x');
    await expect(pending).rejects.toThrow('Daemon frame limit exceeded.');
    expect(socket.destroyed).toBe(true);
  });
});

describe('daemon socket EOF', () => {
  it('classifies EOF during a pending request as a transport disconnect', async () => {
    const socket = new net.Socket();
    const frames = new SocketFrames(socket);
    const pending = frames.read();
    socket.emit('end');
    await expect(pending).rejects.toMatchObject({ code: 'ECONNRESET', message: 'Daemon connection ended.' });
    await expect(frames.read()).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(socket.destroyed).toBe(true);
  });

  it('keeps a complete response received before EOF', async () => {
    const socket = new net.Socket();
    const frames = new SocketFrames(socket);
    socket.emit('data', '{"id":"stop","ok":true,"result":true}\n');
    socket.emit('end');
    await expect(frames.read()).resolves.toEqual({ id: 'stop', ok: true, result: true });
    await expect(frames.read()).rejects.toMatchObject({ code: 'ECONNRESET' });
  });

  it('preserves protocol errors instead of classifying them as disconnects', async () => {
    const socket = new net.Socket();
    const frames = new SocketFrames(socket);
    socket.emit('data', 'not-json\n');
    socket.emit('end');
    const error = await frames.read().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'Malformed daemon frame.');
    expect(error).not.toHaveProperty('code');
  });
});
