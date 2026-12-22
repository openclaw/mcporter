import fs from 'node:fs';
import net from 'node:net';

const [, , socketPath, answer, metadata] = process.argv;
const server = net.createServer((socket) => {
  socket.on('data', (chunk) => {
    const { id } = JSON.parse(chunk.toString());
    const result = { pid: answer === 'self' ? process.pid : 1, socketPath, protocolVersion: 2, servers: [] };
    if (answer === 'once') socket.once('close', () => process.exit(0));
    socket.end(JSON.stringify({ id, ok: true, result }));
  });
});

process.on('message', () => {
  server.close();
  process.disconnect();
});
server.listen(socketPath, () => {
  if (answer === 'abandon') process.exit(0);
  if (metadata) {
    const record = { pid: process.pid, socketPath, protocolVersion: 2, startedAt: Date.now() };
    fs.writeFileSync(metadata, JSON.stringify(record), { mode: 0o600 });
  }
  process.send('ready');
});
