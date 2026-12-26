import type { Command } from 'commander';
import { helpTarget, parseCliArguments } from '../arguments.js';
import { handleDaemonCli, printDaemonHelp } from '../daemon-command.js';
import { CliUsageError } from '../errors.js';
import { beforeSeparator, expectValue, isOptionToken, readOption } from '../flag-utils.js';

export async function runGeneratedCli(
  program: Command,
  argv: string[],
  legacyHelpFlags?: ReadonlyMap<string, string>
): Promise<void> {
  const tokens = beforeSeparator(argv);
  const literalTail = argv.slice(tokens.length);
  const findTool = (name: string) =>
    program.commands.find((cmd) => cmd.name() === name || cmd.aliases().includes(name));
  const prefix = tokens[0] === 'help' && (!findTool('help') || (tokens[1] && !tokens[1].startsWith('-')));
  const help = tokens.includes('--help') || tokens.includes('-h') || prefix;
  let tool: Command | undefined;
  for (let index = prefix ? 1 : 0; index < tokens.length; index++) {
    const { flag: inputFlag, value, width } = readOption(tokens, index);
    const alias = tool && inputFlag === '--help' && width === 1 ? legacyHelpFlags?.get(tool.name()) : undefined;
    const flag = alias ?? inputFlag;
    if (alias) tokens[index] = `${alias}=${value}`;
    if (!tool && flag === 'daemon') {
      const target = helpTarget(argv);
      if (target) {
        printDaemonHelp(target[1]);
        return;
      }
      const { args, globalFlags } = parseCliArguments(argv);
      if (args.shift() !== 'daemon') throw new CliUsageError('Unexpected arguments before daemon.');
      await handleDaemonCli(args, {
        configPath: globalFlags['--config'] ?? '',
        configExplicit: true,
        rootDir: globalFlags['--root'],
      });
      return;
    }
    const options = [...program.options, ...(tool?.options ?? [])];
    const option = options.find((o) => o.long === flag || o.short === flag);
    if (option?.required || (!tool && (flag === '--config' || flag === '--root'))) {
      const registered = options.flatMap(({ short, long }) => [short, long]);
      if (!help) expectValue(option?.long ?? flag, value, width, registered);
      if (width === 2 && value !== undefined && !isOptionToken(value, registered)) {
        // Commander scans for parent short flags before handing tool options to a subcommand.
        if (option?.long && value.startsWith('-')) tokens.splice(index, 2, `${option.long}=${value}`);
        else index++;
      }
    } else if (!flag.trim() && !help) {
      throw new CliUsageError('Expected a non-blank command. Run with --help.');
    } else if (!tool) {
      tool = findTool(flag);
    }
  }
  if (help || !argv.length) {
    (tool ?? program).outputHelp();
    return;
  }
  await program.parseAsync([...tokens, ...literalTail], { from: 'user' });
}
