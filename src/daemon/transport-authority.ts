import type { ServerDefinition } from '../config.js';
import { isExistingChromeDefinition } from './connection-identity.js';
import { BrowserOwnerConflict } from './browser-owner.js';
import type { RetainedChromeDevtoolsRelayDescriptor } from '../chrome-devtools-relay.js';

const authority = Symbol('broker transport authority');
type AuthorizedDefinition = ServerDefinition & {
  [authority]?: {
    validateRequest?: () => Promise<unknown>;
    relayDescriptor?: () => Promise<RetainedChromeDevtoolsRelayDescriptor | undefined>;
  };
};
export function authorizeBrokerDefinition(
  definition: ServerDefinition,
  validateRequest?: () => Promise<unknown>,
  relayDescriptor?: () => Promise<RetainedChromeDevtoolsRelayDescriptor | undefined>
): void {
  Object.defineProperty(definition, authority, { value: { validateRequest, relayDescriptor }, enumerable: true });
}

export async function resolveBrokerRelayDescriptor(
  definition: ServerDefinition
): Promise<RetainedChromeDevtoolsRelayDescriptor | undefined> {
  return await (definition as AuthorizedDefinition)[authority]?.relayDescriptor?.();
}

// Kept on the in-process definition only; neither the callback nor authority crosses IPC.
export function validateBrokerRequestAuthority(definition: ServerDefinition | undefined): Promise<unknown> | undefined {
  return (definition as AuthorizedDefinition | undefined)?.[authority]?.validateRequest?.();
}

export function isBrokerDefinition(definition: ServerDefinition): boolean {
  return Boolean((definition as AuthorizedDefinition | undefined)?.[authority]);
}
export function assertChromeBrokerAuthority(definition: ServerDefinition): void {
  if (isExistingChromeDefinition(definition) && !isBrokerDefinition(definition)) {
    throw new BrowserOwnerConflict('programmatic or ephemeral Chrome attachment must use the daemon-backed runtime');
  }
}
