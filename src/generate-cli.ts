import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  bundleOutput,
  compileBundleWithBun,
  computeCompileTarget,
  resolveBundleTarget,
} from './cli/generate/artifacts.js';
import { fetchTools, resolveServerDefinition } from './cli/generate/definition.js';
import { resolveRuntimeKind } from './cli/generate/runtime.js';
import { MCPORTER_GENERATOR } from './version.js';
import { writeTemplate } from './cli/generate/template.js';
import { validateToolSelection } from './cli/generate/tool-selection.js';
import type { ToolMetadata } from './cli/generate/tools.js';
import { buildToolMetadataList } from './cli/generate/tools.js';
import { type CliArtifactMetadata, serializeDefinition } from './cli-metadata.js';
import { stableJsonStringify } from './stable-json.js';
import type { ServerDefinition } from './config.js';
import type { ServerToolInfo } from './runtime.js';

export interface GenerateCliOptions {
  readonly serverRef: string;
  readonly configPath?: string;
  readonly rootDir?: string;
  readonly outputPath?: string;
  readonly runtime?: 'node' | 'bun';
  readonly bundler?: 'rolldown' | 'bun';
  readonly bundle?: boolean | string;
  readonly timeoutMs?: number;
  readonly minify?: boolean;
  readonly compile?: boolean | string;
  readonly includeTools?: string[];
  readonly excludeTools?: string[];
}

const REPRODUCIBLE_GENERATED_AT = '1970-01-01T00:00:00.000Z';

export async function generateCli(
  options: GenerateCliOptions
): Promise<{ outputPath: string; bundlePath?: string; compilePath?: string }> {
  const runtimeKind = await resolveRuntimeKind(options.runtime, options.compile);
  const bundlerKind = options.bundler ?? (runtimeKind === 'bun' ? 'bun' : 'rolldown');
  if (bundlerKind === 'bun' && runtimeKind !== 'bun') {
    throw new Error('--bundler bun currently requires --runtime bun.');
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  const { definition: baseDefinition, name } = await resolveServerDefinition(
    options.serverRef,
    options.configPath,
    options.rootDir
  );
  const { tools: allTools, derivedDescription } = await fetchTools(
    baseDefinition,
    name,
    options.configPath,
    options.rootDir
  );
  const tools = applyToolFilters(allTools, options.includeTools, options.excludeTools);
  const definition =
    baseDefinition.description || !derivedDescription
      ? baseDefinition
      : { ...baseDefinition, description: derivedDescription };
  const embeddedDefinition = stripBuildSources(definition);
  const serializedDefinition = serializeDefinition(embeddedDefinition);
  const toolMetadata: ToolMetadata[] = buildToolMetadataList(tools, {
    reservedOptionNames: ['raw', 'output', 'timeout', 'help'],
  });
  const embeddedMetadata: CliArtifactMetadata = {
    schemaVersion: 1,
    generatedAt: REPRODUCIBLE_GENERATED_AT,
    generator: MCPORTER_GENERATOR,
    server: {
      name,
      definition: serializedDefinition,
    },
    artifact: {
      path: '',
      kind: 'template',
    },
    invocation: {
      serverRef: stableJsonStringify(serializedDefinition),
      runtime: runtimeKind,
      bundler: bundlerKind,
      timeoutMs,
      minify: options.minify ?? false,
      includeTools: options.includeTools,
      excludeTools: options.excludeTools,
      bundle: typeof options.bundle === 'boolean' ? options.bundle : undefined,
      compile: options.compile,
    },
  };

  const shouldBundle = Boolean(options.bundle ?? options.compile);
  let templateTmpDir: string | undefined;
  let templateOutputPath = options.outputPath;
  if (!templateOutputPath && shouldBundle) {
    templateTmpDir = resolveImplicitTemplateDir(name, serializedDefinition);
    await fs.mkdir(templateTmpDir, { recursive: true });
    templateOutputPath = path.join(templateTmpDir, `${sanitizePathSegment(name) || 'server'}.ts`);
  }
  const templateSourcePath = path.resolve(templateOutputPath ?? `${name}.ts`);
  let resolvedBundleTarget: string | undefined;
  let resolvedCompileTarget: string | undefined;
  if (shouldBundle) {
    resolvedBundleTarget = path.resolve(
      resolveBundleTarget({
        bundle: options.bundle,
        compile: options.compile,
        // Without --output the template sits in a temp dir; a bare --bundle still belongs in the cwd.
        outputPath: options.outputPath
          ? templateSourcePath
          : path.resolve(`${sanitizePathSegment(name) || 'server'}.ts`),
      })
    );
    if (options.compile) {
      resolvedCompileTarget = path.resolve(computeCompileTarget(options.compile, name));
    }
  }
  const runtimeScriptPath = resolvedCompileTarget ?? resolvedBundleTarget ?? templateSourcePath;

  const outputPath = await writeTemplate({
    outputPath: templateOutputPath,
    runtimeScriptPath,
    runtimeKind,
    timeoutMs,
    definition: embeddedDefinition,
    serverName: name,
    tools: toolMetadata,
    generator: MCPORTER_GENERATOR,
    metadata: embeddedMetadata,
  });

  let bundlePath: string | undefined;
  let compilePath: string | undefined;

  try {
    if (resolvedBundleTarget) {
      bundlePath = await bundleOutput({
        sourcePath: outputPath,
        runtimeKind,
        targetPath: resolvedBundleTarget,
        minify: options.minify ?? false,
        bundler: bundlerKind,
      });

      if (resolvedCompileTarget) {
        if (runtimeKind !== 'bun') {
          throw new Error('--compile is only supported when --runtime bun');
        }
        await compileBundleWithBun(bundlePath, resolvedCompileTarget);
        compilePath = resolvedCompileTarget;
        if (!options.bundle) {
          await fs.rm(bundlePath).catch(() => {});
          bundlePath = undefined;
        }
      }
    }
  } finally {
    if (templateTmpDir) {
      await fs.rm(outputPath, { force: true }).catch(() => {});
      await fs.rmdir(templateTmpDir).catch(() => {});
      await fs.rmdir(path.dirname(templateTmpDir)).catch(() => {});
    }
  }

  return { outputPath: options.outputPath ?? outputPath, bundlePath, compilePath };
}

function stripBuildSources(definition: ServerDefinition): ServerDefinition {
  const { source: _source, sources: _sources, ...runtimeDefinition } = definition;
  return runtimeDefinition;
}

function resolveImplicitTemplateDir(serverName: string, definition: ReturnType<typeof serializeDefinition>): string {
  const hash = createHash('sha256').update(stableJsonStringify({ serverName, definition })).digest('hex').slice(0, 12);
  return path.join(process.cwd(), 'tmp', 'mcporter-cli', `${sanitizePathSegment(serverName) || 'server'}-${hash}`);
}

function sanitizePathSegment(value: string): string {
  let segment = '';
  let inRejectedRun = false;

  for (const character of value.toLowerCase()) {
    const code = character.charCodeAt(0);
    const isLetter = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    if (isLetter || isDigit || character === '.' || character === '_' || character === '-') {
      segment += character;
      inRejectedRun = false;
    } else if (!inRejectedRun) {
      segment += '-';
      inRejectedRun = true;
    }
  }

  let start = 0;
  let end = segment.length;
  while (segment.charAt(start) === '-') start += 1;
  while (end > start && segment.charAt(end - 1) === '-') end -= 1;
  return segment.slice(start, end);
}

export function applyToolFilters(
  tools: ServerToolInfo[],
  includeTools?: string[],
  excludeTools?: string[]
): ServerToolInfo[] {
  validateToolSelection(
    includeTools,
    excludeTools,
    'Internal error: both includeTools and excludeTools provided to generateCli.'
  );

  if (includeTools) {
    const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
    const result: ServerToolInfo[] = [];
    const missing: string[] = [];

    for (const name of includeTools) {
      const match = toolMap.get(name);
      if (match) {
        result.push(match);
      } else {
        missing.push(name);
      }
    }

    if (missing.length > 0) {
      throw new Error(
        `Requested tools not found on server: ${missing.join(', ')}. Available tools: ${tools.map((tool) => tool.name).join(', ')}`
      );
    }

    return result;
  }

  if (excludeTools) {
    const excludeSet = new Set(excludeTools);
    const filtered = tools.filter((tool) => !excludeSet.has(tool.name));
    if (filtered.length === 0) {
      throw new Error(
        `All tools were excluded. Exclude list: ${[...excludeSet].join(', ')}. Available tools: ${tools.map((tool) => tool.name).join(', ')}`
      );
    }
    return filtered;
  }

  return tools;
}
