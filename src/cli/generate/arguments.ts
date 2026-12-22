import type { Command } from 'commander';
import { helpTarget, parseCliArguments } from '../arguments.js';
import { handleDaemonCli, printDaemonHelp } from '../daemon-command.js';
import { CliUsageError } from '../errors.js';
import { beforeSeparator, expectValue, readOption } from '../flag-utils.js';

export async function runGeneratedCli(program: Command, argv: string[]): Promise<void> {
  const tokens = beforeSeparator(argv);
  const findTool = (name: string) =>
    program.commands.find((cmd) => cmd.name() === name || cmd.aliases().includes(name));
  const prefix = tokens[0] === 'help' && (!findTool('help') || (tokens[1] && !tokens[1].startsWith('-')));
  const help = tokens.includes('--help') || tokens.includes('-h') || prefix;
  let tool: Command | undefined;
  for (let index = prefix ? 1 : 0; index < tokens.length; index++) {
    const { flag, value, width } = readOption(tokens, index);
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
    const option = [...program.options, ...(tool?.options ?? [])].find((o) => o.long === flag || o.short === flag);
    if (option?.required || (!tool && (flag === '--config' || flag === '--root'))) {
      if (!help) expectValue(option?.long ?? flag, value, width);
      if (width === 2 && !value?.startsWith('-')) index++;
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
  await program.parseAsync(argv, { from: 'user' });
}
