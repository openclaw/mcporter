import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const digits = '730027840032501799';

export function responseFor(request) {
  if (request.id === undefined) return undefined;
  let result;
  if (request.method === 'initialize') {
    result = JSON.stringify({
      protocolVersion: request.params.protocolVersion,
      serverInfo: { name: 'synthetic-precision', version: '1' },
      capabilities: { tools: {} },
    });
  } else if (request.method === 'tools/list') {
    result = JSON.stringify({ tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }] });
  } else if (request.method === 'tools/call') {
    const args = request.params.arguments;
    const payload = `{"project_id":${args.string ? JSON.stringify(digits) : digits}}`;
    result = args.text
      ? JSON.stringify({ content: [{ type: 'text', text: payload }] })
      : `{"content":[],"structuredContent":${payload}}`;
  } else {
    return JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
  }
  return `{"jsonrpc":"2.0","id":${JSON.stringify(request.id)},"result":${result}}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for await (const line of createInterface({ input: process.stdin })) {
    const response = responseFor(JSON.parse(line));
    if (response) process.stdout.write(`${response}\n`);
  }
}
