import { fileURLToPath } from 'node:url';
import { createRuntime, createServerProxy } from '../../src/index.js';

const configPath = fileURLToPath(new URL('./mcporter.json', import.meta.url));
const runtime = await createRuntime({ configPath });
try {
  const floo = createServerProxy(runtime, 'floo');
  const result = await floo.call('list_orgs');
  console.log(result.text() ?? JSON.stringify(result.json(), null, 2));
} finally {
  await runtime.close();
}
