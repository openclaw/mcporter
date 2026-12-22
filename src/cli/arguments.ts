import { splitCommandLine } from './adhoc-server.js';
import { parseLeadingCallExpression } from './call-argument-expression.js';
import { parseKeyValueToken, shouldPromoteSelectorToCommand, takeCallTargets } from './call-argument-values.js';
import { inferSelectorCommand } from './command-inference.js';
import { CALL_TARGET_FLAGS, COMMAND_OPTIONS, GLOBAL_FLAGS, registeredFlags } from './command-options.js';
import { CliUsageError } from './errors.js';
import { beforeSeparator, expectValue, type FlagMap, isOptionToken, readOption } from './flag-utils.js';
import { isHelpToken, isVersionToken } from './help-output.js';
import { looksLikeHttpUrl } from './http-utils.js';

const nested = new Set(['config', 'daemon', 'vault']);
// No option accepts a blank value. Only these commands forward literal argv after '--'.
// Quoted stdio strings and structured payloads stay opaque to the CLI parser.
const literalTails = new Set(['call', 'config add', 'record', 'replay']);

function rootCommand(token: string) {
  if (token === 'describe' || token === 'list-tools') return { command: 'list' };
  if (token === 'resources') return { command: 'resource' };
  if (nested.has(token) || Object.hasOwn(COMMAND_OPTIONS, token) || isVersionToken(token)) return { command: token };
  return { command: inferSelectorCommand(token) ?? 'list', implicit: true };
}

export function helpTarget(argv: readonly string[]): string[] | undefined {
  const tokens = beforeSeparator(argv);
  if (!tokens.some(isHelpToken)) return undefined;
  const words: string[] = [];
  let help = false;
  for (let i = 0; i < tokens.length; i++) {
    const { flag, value, width } = readOption(tokens, i);
    const command = words[0] && rootCommand(words[0]).command;
    const path = command && nested.has(command) ? words.join(' ') : (command ?? '');
    const spec = COMMAND_OPTIONS[path];
    const toolFlag =
      command === 'call' && flag.startsWith('--') && !spec?.switches?.includes(flag) && flag !== '--help';
    if (GLOBAL_FLAGS.includes(flag) || spec?.values?.includes(flag) || spec?.optional?.includes(flag) || toolFlag) {
      if (width === 2 && value !== undefined && !isOptionToken(value, registeredFlags(path))) i++;
    } else if (isHelpToken(tokens[i]!) && !(flag === 'help' && words[0] === 'config' && words.length > 1)) {
      help = true;
    } else if (flag.trim() && !flag.startsWith('-') && words.length < 2) {
      words.push(flag);
    }
  }
  if (!help) return undefined;
  const [command, subcommand] = words;
  if (!command) return [];
  if (nested.has(command) && subcommand) return [command, subcommand];
  return [rootCommand(command).command];
}

function validateExecutable(value: string, flag: string) {
  if (/^\s*['"]/.test(value) && !splitCommandLine(value)[0]?.trim()) {
    throw new CliUsageError(`${flag} requires a non-blank executable before any arguments.`);
  }
}

function suppliesCallTarget(token: string): boolean {
  validateExecutable(token, 'call');
  const open = token.indexOf('(');
  const expression = open !== -1 && token.trimEnd().endsWith(')');
  if (!expression && shouldPromoteSelectorToCommand(token)) return true;
  const name = (expression ? token.slice(0, open) : token).trim();
  if (looksLikeHttpUrl(name)) return true;
  const dot = name.indexOf('.');
  if (!name || dot === 0 || dot === name.length - 1) {
    throw new CliUsageError(
      'Expected a non-blank server and tool in <server>.<tool>. Omit the dot to infer a single tool.'
    );
  }
  return !expression || dot > 0;
}

function hasCallTarget(key: 'server' | 'tool', tokens: string[], flags: Set<string>): boolean {
  if (flags.has(`--${key}`) || (key === 'server' && flags.has('--mcp'))) return true;
  if (!tokens.length) return false;
  const expression = parseLeadingCallExpression(tokens[0]!);
  if (expression?.[key]) return true;
  if (key === 'server') return false;
  const target = takeCallTargets(
    [...tokens],
    {
      server: flags.has('--server') || flags.has('--mcp'),
      tool: false,
      stdio: flags.has('--stdio'),
      http: flags.has('--http-url') || flags.has('--sse'),
    },
    true
  );
  return !!target.tool;
}

export function parseCliArguments(argv: readonly string[]) {
  const globalFlags: FlagMap = {};
  const args: string[] = [];
  // Keep optional paths and named call data from displacing positional targets during downstream scans.
  const deferredArgs: string[] = [];
  const seen = new Set<string>();
  const flags = new Set(beforeSeparator(argv).map((_, index) => readOption(argv, index).flag));
  const explicitServer = CALL_TARGET_FLAGS.some((flag) => flags.has(flag));
  const adHoc = flags.has('--stdio') || flags.has('--http-url') || flags.has('--sse');
  let command = '';
  let registered = registeredFlags(command);
  let positionals = 0;
  let firstPositional: string | undefined;
  const callPositionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      if (!literalTails.has(command)) {
        const spec = COMMAND_OPTIONS[command];
        const targets = argv.slice(i + 1);
        const max = spec?.max ?? (spec?.target ? 1 : 0);
        if (!targets.length || positionals + targets.length > max || targets.some((target) => !target.trim())) {
          throw new CliUsageError(`Expected a non-blank target after '--'. Run 'mcporter help ${command}'.`);
        }
        positionals += targets.length;
      }
      args.push(...deferredArgs.splice(0), ...argv.slice(i));
      break;
    }
    const { flag, value, width } = readOption(argv, i);
    if (GLOBAL_FLAGS.includes(flag)) {
      globalFlags[flag] = expectValue(flag, value, width, registered);
      i += width - 1;
      continue;
    }
    if (!token.trim()) {
      const target = command ? `argument for mcporter ${command}` : 'command';
      throw new CliUsageError(`Expected a non-blank ${target}. Run 'mcporter help ${command}'.`);
    }
    if (!command) {
      const route = rootCommand(token);
      command = route.command;
      registered = registeredFlags(command);
      if (!route.implicit) {
        args.push(token);
        continue;
      }
      if (command === 'call') args.push('call');
    }
    if (nested.has(command)) {
      command += ` ${token}`;
      registered = registeredFlags(command);
      if (!Object.hasOwn(COMMAND_OPTIONS, command)) throw new CliUsageError(`Unknown command '${command}'.`);
      args.push(token);
      continue;
    }
    const spec = COMMAND_OPTIONS[command];
    if (!spec) throw new CliUsageError(`Unexpected argument for ${command}.`);
    if (spec.switches?.includes(flag)) {
      if (width === 1) throw new CliUsageError(`Flag '${flag}' takes no value. Use ${flag} alone.`);
      args.push(flag);
      seen.add(flag);
      continue;
    }
    const optional = spec.optional?.includes(flag);
    if (optional && width === 2 && (value === undefined || isOptionToken(value, registered))) {
      deferredArgs.push(flag);
      continue;
    }
    if (optional || spec.values?.includes(flag) || (command === 'call' && flag.startsWith('--'))) {
      const input = expectValue(flag, value, width, registered);
      if (flag === '--stdio' || (flag === '--command' && command !== 'call')) validateExecutable(input, flag);
      (optional ? deferredArgs : args).push(...argv.slice(i, i + width));
      seen.add(flag);
      i += width - 1;
      continue;
    }
    if (command !== 'list' && command !== 'call' && isOptionToken(token, registered)) {
      throw new CliUsageError(`Unexpected ${command} option '${flag}'.`);
    }
    if (command === 'generate-cli' || (command === 'config add' && positionals === 1))
      validateExecutable(token, command);
    if (command === 'call') {
      const selector = !positionals && !explicitServer && !seen.has('--server');
      const inlineTarget =
        (!positionals && /^[^:=]*\(/.test(token)) ||
        (selector &&
          (looksLikeHttpUrl(token) ||
            (shouldPromoteSelectorToCommand(token) && !/^[^\s:=]+[:=]/.test(token)) ||
            /^[a-z]:[\\/]/i.test(token)));
      const named = inlineTarget ? undefined : parseKeyValueToken(token, value);
      if (named?.key === 'tool' || named?.key === 'server') {
        const alias = `--${named.key}`;
        if (!seen.has(alias) && !hasCallTarget(named.key, callPositionals, flags)) {
          expectValue(named.key, named.rawValue, 1);
          seen.add(alias);
          if (!positionals) {
            flags.add(alias);
          }
        }
      }
      if (named) {
        // Bind a separate colon value before any downstream option scan can reinterpret it.
        const bound = named.consumed === 2 ? `${named.key}=${named.rawValue}` : token;
        const alias = named.key === 'tool' || named.key === 'server';
        if (alias || adHoc) {
          args.push(bound);
          if (!alias || positionals) callPositionals.push(bound);
        } else deferredArgs.push(bound);
        i += named.consumed - 1;
        continue;
      }
    }
    if (command === 'call') callPositionals.push(token);
    firstPositional ??= token;
    positionals++;
    if (positionals > (spec.max ?? (spec.target ? 1 : 0))) {
      throw new CliUsageError(`Unexpected ${command} argument '${token}'.`);
    }
    args.push(token);
  }
  const spec = COMMAND_OPTIONS[command];
  if (spec?.target && (!spec.targetWhen || spec.targetWhen.some((flag) => seen.has(flag)))) {
    const suppliedByFlag = spec.targetFlags?.some((flag) => seen.has(flag));
    const needsSelector = !suppliedByFlag;
    if (command === 'call' && firstPositional && (needsSelector || firstPositional.includes('('))) {
      if (!suppliesCallTarget(firstPositional)) positionals = 0;
    }
    const minimum = (spec.min ?? 1) - (suppliedByFlag ? 1 : 0);
    if (positionals < minimum || (spec.required && !spec.required.some((flag) => seen.has(flag)))) {
      throw new CliUsageError(`Usage: mcporter ${command} ${spec.target}`);
    }
  }
  if (command === 'vault') throw new CliUsageError('Usage: mcporter vault <set|clear> ...');
  args.push(...deferredArgs);
  return { args, globalFlags };
}
