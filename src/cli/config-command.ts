import { handleAddCommand } from './config/add.js';
import { handleLoginCommand, handleLogoutCommand } from './config/auth.js';
import { handleDoctorCommand } from './config/doctor.js';
import { handleGetCommand } from './config/get.js';
import { consumeInlineHelpTokens, isHelpToken, printConfigHelp } from './config/help.js';
import { handleImportCommand } from './config/import.js';
import { handleListCommand } from './config/list.js';
import { handleRemoveCommand } from './config/remove.js';
import type { ConfigCliOptions } from './config/types.js';
import { CliUsageError } from './errors.js';

export async function handleConfigCli(options: ConfigCliOptions, args: string[]): Promise<void> {
  const subcommand = args.shift();
  if (!subcommand || isHelpToken(subcommand)) {
    printConfigHelp();
    return;
  }

  if (subcommand === 'help') {
    const target = args[0];
    printConfigHelp(target && !isHelpToken(target) ? target : undefined);
    return;
  }

  if (consumeInlineHelpTokens(args)) {
    printConfigHelp(subcommand);
    return;
  }

  switch (subcommand) {
    case 'list':
      return handleListCommand(options, args);
    case 'get':
      return handleGetCommand(options, args);
    case 'add':
      return handleAddCommand(options, args);
    case 'remove':
      return handleRemoveCommand(options, args);
    case 'import':
      return handleImportCommand(options, args);
    case 'login':
      return handleLoginCommand(options, args);
    case 'logout':
      return handleLogoutCommand(options, args);
    case 'doctor':
      return handleDoctorCommand(options, args);
    default:
      throw new CliUsageError(`Unknown config subcommand '${subcommand}'. Run 'mcporter config --help'.`);
  }
}
