import { expectValue, readOption, takeTarget } from './flag-utils.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ServerDefinition } from '../config.js';
import type { Runtime } from '../runtime.js';
import { type EmitMetadata, renderClientModule, renderTypesModule, type ToolDocEntry } from './emit-ts-templates.js';
import { extractGeneratorFlags } from './generate/flag-parser.js';
import { MCPORTER_GENERATOR } from '../version.js';
import type { ToolMetadata } from './generate/tools.js';
import { extractHttpServerTarget } from './http-utils.js';
import { buildToolDoc } from './list-detail-helpers.js';
import { consumeTextOrJson } from './output-format.js';
import { findServerByHttpUrl } from './server-lookup.js';
import { loadToolMetadata } from './tool-cache.js';
import { CliUsageError } from './errors.js';

interface ParsedEmitTsOptions {
  mode: 'types' | 'client';
  includeOptional: boolean;
  format: 'text' | 'json';
  server: string;
  outPath: string;
  typesOutPath?: string;
}

export async function handleEmitTs(runtime: Runtime, args: string[]): Promise<void> {
  const options = parseEmitTsArgs(args);
  const definition = getServerDefinition(runtime, options.server);
  const metadataEntries = await loadToolMetadata(runtime, options.server, {
    includeSchema: true,
    autoAuthorize: false,
  });
  const metadata: EmitMetadata = {
    server: definition,
    generatorLabel: `${MCPORTER_GENERATOR.name}@${MCPORTER_GENERATOR.version}`,
    generatedAt: new Date(),
  };
  const docEntries = buildDocEntries(options.server, metadataEntries, options.includeOptional);
  const interfaceName = buildInterfaceName(options.server);

  if (options.mode === 'types') {
    const source = renderTypesModule({ interfaceName, docs: docEntries, metadata, signatureStyle: 'positional' });
    await writeFile(options.outPath, source);
    if (options.format === 'json') {
      console.log(
        JSON.stringify(
          {
            mode: 'types',
            server: options.server,
            outPath: options.outPath,
          },
          null,
          2
        )
      );
    } else {
      console.log(`Emitted TypeScript definitions for ${options.server} → ${options.outPath}`);
    }
    return;
  }

  const typesOutPath = options.typesOutPath ?? deriveTypesOutPath(options.outPath);
  const reservedTools = docEntries.filter(({ toolName }) => toolName === 'close' || toolName === 'then');
  const clientDocs = docEntries.filter((entry) => !reservedTools.includes(entry));
  if (reservedTools.length > 0) {
    console.warn(
      `Skipping client methods ${reservedTools.map(({ toolName }) => JSON.stringify(toolName)).join(', ')}: ` +
        'these names conflict with client cleanup or Promise resolution. ' +
        'Use runtime.callTool() for these tools; --mode types includes every tool.'
    );
  }
  const typesSource = renderTypesModule({ interfaceName, docs: clientDocs, metadata, signatureStyle: 'object' });
  const clientSource = renderClientModule({ interfaceName, docs: clientDocs, metadata });
  await writeFile(typesOutPath, typesSource);
  await writeFile(options.outPath, clientSource);
  if (options.format === 'json') {
    console.log(
      JSON.stringify(
        {
          mode: 'client',
          server: options.server,
          clientOutPath: options.outPath,
          typesOutPath,
        },
        null,
        2
      )
    );
  } else {
    console.log(`Emitted client + types for ${options.server} → ${options.outPath} / ${typesOutPath}`);
  }
}

export function printEmitTsHelp(): void {
  console.error(
    [
      'Usage: mcporter emit-ts <server> --out <file> [flags]',
      '',
      'Flags:',
      '  --mode types|client     Emit declarations only or client + declarations.',
      '  --out <path>            Output .ts/.d.ts file.',
      '  --types-out <path>      Declaration output path for --mode client.',
      '  --include-optional      Include optional schema fields in signatures.',
      '  --json                  Print a JSON summary.',
    ].join('\n')
  );
}

export function parseEmitTsArgs(args: string[]): ParsedEmitTsOptions {
  const { includeOptional = false } = extractGeneratorFlags(args, { allowIncludeOptional: true });
  const format = consumeTextOrJson(args);
  let mode: ParsedEmitTsOptions['mode'] = 'types';
  let outPath: string | undefined;
  let typesOutPath: string | undefined;
  for (let index = 0; index < args.length;) {
    const { flag: token, value: raw, width } = readOption(args, index);
    if (token === '--') break;
    if (token === '--out' || token === '--types-out') {
      const value = expectValue(token, raw, width);
      if (token === '--out') outPath = value;
      else typesOutPath = value;
    } else if (token === '--mode') {
      const value = raw;
      if (value !== 'types' && value !== 'client') throw new CliUsageError("--mode must be 'types' or 'client'.");
      mode = value;
    } else {
      if (token?.startsWith('--')) throw new CliUsageError(`Unknown flag '${token}' for emit-ts.`);
      index++;
      continue;
    }
    args.splice(index, width);
  }
  const server = takeTarget(args);
  if (!server) {
    throw new CliUsageError('Usage: mcporter emit-ts <server> --out <file> [--mode types|client]');
  }
  if (!outPath) {
    throw new CliUsageError("Flag '--out' is required for emit-ts.");
  }
  if (mode === 'client' && !outPath.endsWith('.ts')) {
    throw new CliUsageError('--out should point to a .ts file when --mode client is used.');
  }
  if (mode === 'types' && !outPath.endsWith('.ts')) {
    throw new CliUsageError('--out should be a .ts or .d.ts file for --mode types.');
  }
  return {
    server,
    outPath: path.resolve(outPath),
    mode,
    includeOptional,
    typesOutPath: typesOutPath ? path.resolve(typesOutPath) : undefined,
    format,
  };
}

function getServerDefinition(runtime: Runtime, selector: string): ServerDefinition {
  try {
    return runtime.getDefinition(selector);
  } catch (error) {
    const resolved = resolveHttpServerName(runtime, selector);
    if (resolved) {
      return runtime.getDefinition(resolved);
    }
    if (error instanceof Error) {
      throw new Error(error.message, { cause: error });
    }
    throw error;
  }
}

function resolveHttpServerName(runtime: Runtime, selector: string): string | undefined {
  const target = extractHttpServerTarget(selector);
  if (!target) {
    return undefined;
  }
  return findServerByHttpUrl(runtime.getDefinitions(), target);
}

export function buildDocEntries(
  serverName: string,
  metadataEntries: ToolMetadata[],
  includeOptional: boolean
): ToolDocEntry[] {
  return metadataEntries.map((entry) => {
    const doc = buildToolDoc({
      serverName,
      toolName: entry.tool.name,
      description: entry.tool.description,
      outputSchema: entry.tool.outputSchema,
      options: entry.options,
      requiredOnly: !includeOptional,
      colorize: false,
      defaultReturnType: 'CallResult',
    });
    return {
      toolName: entry.tool.name,
      inputSchema: entry.tool.inputSchema,
      outputSchema: entry.tool.outputSchema,
      doc,
    };
  });
}

export function buildInterfaceName(serverName: string): string {
  const cleaned = serverName
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('');
  const base = cleaned.length > 0 ? cleaned : 'Server';
  const identifier = /^[0-9]/.test(base) ? `Server${base}` : base;
  return `${identifier}Tools`;
}

export function deriveTypesOutPath(tsPath: string): string {
  const dir = path.dirname(tsPath);
  const base = path.basename(tsPath, path.extname(tsPath));
  return path.join(dir, `${base}.d.ts`);
}

async function writeFile(targetPath: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, `${contents}\n`, 'utf8');
}
