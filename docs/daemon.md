---
summary: 'Single-user daemon, immutable configuration views, exclusive existing-Chrome ownership, and deliberate migration.'
read_when:
  - 'Configuring keep-alive servers, the daemon, serve mode, or Chrome DevTools'
---

# Single-user daemon

The daemon owns keep-alive MCP transports across ordinary CLI invocations. Its production locator is the OS account's home directory, under `.mcporter/daemon/user.sock`. Configuration filenames, working directories, HOME, and XDG overrides do not select another production daemon. The host starts without loading a caller's keep-alive list. Project idle settings do not shut down this shared host.

Clients resolve their own configuration and imports, then register an immutable view. Calls identify the daemon generation, opaque view handle, and local server alias. Replacing a configuration registers another view without replacing the host or disturbing calls already using the previous view. List and serve visibility are local to that view; the host checks tool filters again on direct calls. A client retains each captured view through registration, authenticated RPC setup, and operation settlement. Replacing definitions or closing the client waits for those captured operations before releasing their handles; later operations use the replacement view. Releasing a view or exiting a CLI does not close the shared transport. Abandoned views expire after 15 minutes; active requests retain their view. The host bounds views and transports and refuses excess registrations rather than retaining unlimited state.

Equivalent definitions share a connection independently of their aliases, descriptions, source filenames, and tool filters. Effective executable, ordered arguments, cwd, environment, protocol/client identity, HTTP options, and credential ownership remain part of connection identity. HTTP/authenticated aliases retain separate credential identities. Explicit environment values override inherited values before identity is computed. Environment maps travel with transport setup rather than being installed into the host's shared process environment. OAuth vaults, legacy caches, refresh locks, browser suppression, and timeouts are scoped to each connection's async context.

For generic stdio, inherited `PWD` is set to the actual child cwd and inherited shell bookkeeping (`SHLVL`, `OLDPWD`, `_`) is omitted; changing only the caller's directory, shell nesting or previous command does not split a fixed launch context. Explicitly configured values for those keys, terminal/editor routing variables (including `VSCODE_IPC_HOOK_CLI` and `WEZTERM_PANE`), other environment values, executable/arguments and actual child cwd remain meaningful. HTTP aliases are a conservative exception to alias-independent pooling: each alias remains its existing credential owner, even when OAuth is inferred later and the URL/headers match. Such aliases use separate MCP sessions.

## Commands and status

```sh
mcporter daemon start
mcporter daemon status
mcporter daemon status --json
mcporter daemon stop
mcporter daemon restart
mcporter daemon migrate
```

`daemon <command> --help`, `-h`, or `help` prints usage before any daemon lifecycle action. For literal flag names, write `--log-file=--help` or `--log-servers=-h`. A separate `--help` or `-h` always displays help.

Explicit starts and automatic launches report process creation failures immediately with the executable and OS error. After a successful spawn, clients wait up to 45 seconds for authenticated daemon readiness; a timeout includes `mcporter daemon start --foreground --log` guidance for diagnosing startup.

An orderly daemon socket EOF is a transport disconnect. `daemon stop` tolerates it when shutdown closes the connection before a reply. Other requests still report the disconnect without replaying the operation, and authentication or malformed-protocol errors remain failures.

Start the daemon with `--log-servers name,other-name` to log activity only for those caller-visible server aliases, even when multiple aliases share one retained connection. The filter applies to stdout and the log file. Plain `--log` logs activity for every alias; host-level shutdown diagnostics remain visible in either mode.

Status describes the global host. JSON includes `pid`, `protocolVersion`, `generation`, `views`, and `servers`. Each connection has a non-secret `connectionId`, `connectionGeneration`, `connected`, `activeCalls`, and `lastUsedAt`. `browserOwner`, when present, identifies its connection and state. Opaque connection identifiers deliberately do not reveal environment values, credentials, child arguments, or URLs. The socket is mode 0600 in an owner-only mode 0700 directory. Windows uses a user/namespace-specific named pipe and a protected, verified current-user-only directory ACL. Both platforms authenticate the host and client with fresh, connection-bound HMAC challenges before transmitting resolved configuration. An impostor listener cannot obtain the configuration. No key is sent over the socket or pipe.

`stop` refuses to close while calls remain active or retirement is already unverified, leaving admission open after these upfront refusals. Retry stop after those calls finish. Once shutdown starts retiring transports, admission stays closed if retirement fails. Ordinary clients never request a shared server restart in response to a failed call. Protocol errors and daemon-generation changes are returned to the caller; an uncertain request is not replayed against a replacement host.

If an idle configuration view expires, the client renews that same resolved configuration and retries the rejected operation once, only when the daemon confirms rejection before dispatch. Concurrent callers share the renewal. Configuration replacement, client release, or a changed daemon generation prevents replay. Both client and daemon must support the renewal marker; older peers still return the expiry error.

Ordinary application errors and timeouts leave healthy connections intact. A timeout has an unknown outcome and is never replayed. After an HTTP rejection, the next explicit call reconnects the transport; the rejected request is never replayed, and its diagnostic includes the HTTP status. After a definitive transport close, the host retires the old transport and its owned process tree before creating a new connection generation. Concurrent callers serialize behind that reconnect. A retirement failure blocks replacement instead of allowing overlapping children.

After a Linux or macOS reboot, the next keep-alive request or `daemon start` can start a fresh daemon automatically. Under the startup lock, the host checks that the socket is absent or refuses connections and that `user.json` records a different kernel boot UUID on this same host. Linux checks that `/proc/sys/kernel/random/boot_id` comes from procfs and binds it to a fingerprint of the machine ID, PID namespace and DMI product UUID. When DMI is unavailable to the user, Linux can use permanent network device addresses. A container-supplied boot ID blocks recovery. macOS uses `kern.bootsessionuuid` with a fingerprint of the platform UUID. Recovery requires a recognized local filesystem on Linux or the same filesystem type as the system volume on macOS. This protects shared network homes even when virtual machines have matching identifiers. A reused PID does not prevent recovery. No process is signalled and no interrupted call is replayed. A reboot cannot establish the outcome of a remote operation.

A live listener, a same-boot crash, another host or namespace, Windows, or missing or unreadable evidence blocks automatic recovery. Older singleton records lack boot evidence. Neither the recorded time nor an absent PID proves a reboot. If startup is blocked, verify that the daemon and its transports have stopped on the original host before moving the stale `user.json` and `user.sock` aside and starting again. Keep `user.key` in place.

### Server and host idle timeouts

By default, generic keep-alive transports retire after four hours (14,400,000 ms) with no queued or active calls. The next call starts a fresh session. This applies to shorthand, object and built-in keep-alive settings. An explicit `lifecycle.idleTimeoutMs` wins. Use `"lifecycle": { "mode": "keep-alive", "idleTimeoutMs": 0 }` to disable idle retirement. Equivalent definitions with the default and an explicit four hours share a transport. Different deadlines, the opt-out and different effective environments still use separate transports.

`mcporter daemon status --json` reports the effective limit in `servers[].idleTimeoutMs`, including `14400000` for the default and `0` for the opt-out. A new daemon applies the default when an older client omits the timeout. A new client sends four hours explicitly to older daemons and uses their existing indefinite retention for zero. Older daemons omit the field for that policy. Upgrade all readers of the configuration file before using zero.

Idle periods longer than the native timer limit (2,147,483,647 ms) retain their full configured deadline: the broker and host wait in bounded slices, recheck elapsed inactivity, and extend the deadline on activity. Blocked shutdowns do not spin on an expired deadline. Expiry retires the owned process tree; the next explicit call creates one new connection generation. Chrome owners stay retained across idle gaps. An unknown-outcome timeout also blocks automatic idle retirement until a definitive disconnect/recovery or deliberate operator stop. Status explains these exemptions with `idleBlocked` (`browser-owner` or `unknown-outcome`). Failed retirements block automatic replacement.

The broker holds at most 256 transports. At that limit, before creating a new one, it retires the least recently used transport that has no queued or active call, already idle-retired ones and failed connects first; this can retire a quiet live session before its configured idle deadline, or one with no idle timeout at all. That caller's next call creates a new connection (and respawns a stdio child), so server-side session state may be lost. Below the limit, no capacity reclamation occurs. Chrome owners, unknown outcomes and failed retirements are never reclaimed, and `transport_limit` is returned only when no transport can be reclaimed: retry after active calls finish, and use `mcporter daemon stop` to drain transports if it persists.

Only `daemonIdleTimeoutMs` in the selected canonical user config controls automatic host shutdown. Project/explicit caller settings do not control it. The host may stop after the configured inactivity period only when no active calls, reserved Chrome owner, unknown outcomes or failed retirements remain. Status exposes the canonical `idleTimeoutMs` and `idleShutdownBlocked`. Explicit generic/test namespaces have no canonical-user idle authority; per-server idle expiry still applies there.

## Existing Chrome ownership

Chrome DevTools auto-connect definitions share one existing-local-Chrome ownership domain. A browser owner is reserved synchronously before discovery, relay authentication, or child launch. Equivalent definitions join that owner. Incompatible pending or live definitions receive `browser_owner_conflict`; this error is non-retryable and leaves the owner intact. Plain launches such as `npx -y chrome-devtools-mcp`, without auto-connect, connection or browser-selection flags, or ambiguous wrappers, launch their own browser and run as ordinary stdio servers: they reserve no existing-Chrome owner and need no canonical Chrome configuration or MCP client identity.

The host reads canonical global policy before accepting requests. It uses normal global-file precedence in the OS-account context: `.mcporter/mcporter.json`, then `.mcporter/mcporter.jsonc`, selecting only the first existing file. Caller XDG overrides do not select canonical authority; alternate `.config` files are not additional owners. Nonstandard global locations require operator reconciliation before cutover. Home expansion and placeholders use the canonical account context.

Applicable supported auto-connect definitions constrain the complete canonical connection contract. Genuinely conflicting applicable definitions are refused. Unrelated plain or unsupported Chrome definitions do not poison a supported owner; unsupported existing-browser definitions are refused if requested. The owner launches with its retained canonical environment. Caller shell/GUI environment differences do not change that context. The same requested executable name uses the canonical PATH resolution, including for a GUI caller with no PATH. Explicit requested env (including PATH), executable, arguments, cwd, authentication, endpoint and security settings must match the canonical contract. Caller relay/OpenClaw process controls cannot rewrite it; put intended controls in the canonical definition itself. An explicit temporary config, caller HOME, or process-level `off` cannot weaken canonical `require`.

Supported auto-connect commands use the relay implementation. Under shared ownership both `require` and `prefer` fail closed if relay authentication or handoff fails: neither silently starts direct remote debugging. Direct auto-connect with `off` requires explicit matching canonical configuration. Logical discovery endpoint, keyId rotation and security settings participate in retained ownership; changes return a conflict while leaving the owner untouched. Non-auto-connect commands with browser URLs, WebSocket endpoints/headers, channel, executable-path or user-data-directory selectors (including their aliases), and ambiguous wrappers are refused because they may reach an existing or user-selected browser. This refusal applies even without a reserved owner, including ostensibly remote or isolated profiles. Programmatic/ephemeral existing-Chrome transports must use the daemon-backed runtime or fail explicitly before attachment.

**One retained connection is one shared MCP session.** Chrome tools that rely on selected-page state do not provide per-caller isolation. Selecting a page in one caller can change the target of another caller's later operation. Transport pooling and tool filters do not solve that protocol limitation. The host serializes individual tool calls. Select-then-act sequences still span multiple calls: callers must coordinate access and verify targets. Per-view filters do not create independent page selections. Generic stateful MCP servers likewise retain their shared session semantics.

A healthy retained connection avoids reattachment between ordinary invocations. A crash, deliberate restart, migration, or explicit recovery can still require another browser permission prompt.

Background process-tree queries run without opening a Windows console window during stdio server cleanup.
Windows termination errors are ignored only when a follow-up probe confirms the process has exited; permission errors on live processes remain visible.

Windows directory verification reads ownership and access rules without requiring the audit-security privilege or an elevated shell. Existing owner, protected-DACL, access-rule, and reparse-point checks still apply.

## Deliberate migration from per-config daemons

Older per-config daemons are an incompatible live ownership contract. The candidate scans known daemon directories for legacy metadata and probes live owners. A live or unverified legacy process blocks startup. The candidate does not silently kill a process, fall back to the legacy protocol, or claim to transfer a stdio/CDP connection.

A running PID can belong to an unrelated process that reused it after a legacy host died. The scan ignores such a record, leaving it in place as it does a record whose PID has exited, only when the legacy endpoint was abandoned and the process now holding the PID started more than one minute after the record's `startedAt`, which legacy hosts write after they start. On POSIX, abandoned means the path still holds the current user's socket file, which refuses connections, as after a crash or reboot; on Windows, the pipe is gone. A missing POSIX socket file, any listener, an unobservable start time or a missing `startedAt` keeps the record blocking, because an orderly legacy shutdown removes its socket before it has retired its transports. The comparison uses wall-clock timestamps, so the drain steps below still apply.

1. Upgrade **all** invoking clients and generated bundles. Old binaries cannot honor the new ownership lock.
2. Stop admitting old work and wait for legacy calls to complete.
3. Inspect `mcporter daemon migrate`; output reports live legacy PIDs and whether their socket identity was verified. Records ignored because their PID was reused are named on stderr; stdout stays the JSON list. Inspection does not change directory permissions or create missing directories. An empty result means no live legacy owners were found; directory migration may still be required.
4. After independently confirming the drain, run:

   ```sh
   mcporter daemon migrate --stop-legacy --confirmed-drained
   ```

5. The confirmed migration upgrades known, current-user-owned ordinary POSIX legacy directories from exactly mode 0755 to 0700, including empty directories or state whose old processes have already stopped. It checks directory ownership and identity through a non-symlink file descriptor, changes permissions through that descriptor, and revalidates the path. Existing 0700 directories remain valid; missing singleton directories are created private. Symlinks, other owners, files, and other modes (including group/world-writable directories) require manual resolution and are never automatically repaired. Windows retains its current-user-only ACL verification.
6. The migration command waits for the verified old host and its observed, same-user child tree to retire, using process start identities to distinguish PID reuse. An interrupted or unsuccessful retirement leaves a marker that blocks new startup; rerunning migration rechecks retirement. Resolve unverified ownership manually. The command never signals a PID taken only from metadata.

Ordinary startup refuses legacy 0755 permissions with guidance to use the explicit migration command; it never silently changes existing directory permissions. Upgrade all clients and confirm the drain even when only the directory permissions need migration.

Legacy daemons in nonstandard historic namespaces must be inventoried by the operator. Mixed old/new clients and unidentified legacy namespaces cannot provide universal exclusive ownership.

Process-query failures and unverified owner or start identities block retirement. Empty or malformed helper output is never accepted as proof of exit. Windows observations query owners only for the selected process tree; retirement polls target the captured PIDs and preserve start identities to detect reuse. A Windows query that times out or exits unsuccessfully gets one fresh read-only attempt, with a five-second timeout per attempt. Persistent failures, spawn errors, oversized output, and invalid observations still block retirement; tool calls and process-stop requests are not replayed.

On POSIX systems, process inventory uses `ps` from `PATH`; no fixed `/bin/ps` location is required.

## Explicit test namespaces

`MCPORTER_DAEMON_DIR=/absolute/private/directory` preserves intentional isolation. Each explicit directory has its own `daemon/user.sock` and `daemon/user.json`, within that generic/test namespace. Use a short, mode-0700 temporary directory for fixtures and set HOME/XDG to throwaway locations as well. `daemon stop` in that namespace affects only that namespace.

This is an explicit exception to OS-user singleton scope for generic transports. Existing-local-Chrome requests outside the canonical OS-user namespace are refused before discovery or child launch, so this setting cannot create a second supported Chrome owner. Synthetic Chrome tests substitute an isolated OS-account home inside the test harness; there is no production environment flag to bypass the namespace restriction. HOME/XDG overrides alone are **not** test isolation for daemon operations.

## Serve and generated entrypoints

For HTTP tunnels, container port mappings, LAN names and reverse proxies, see
[Forwarded ports and host names](cli-reference.md#forwarded-ports-and-host-names).
The `serveHttp` option `allowedHosts` takes the same entries as repeated
`--allow-host` flags. These settings belong to the listener.

`mcporter serve --stdio` and `mcporter serve --http <port>` register the caller's view. `--servers` selects visible aliases, and per-view filters constrain tool advertisements and calls. A generated keep-alive runtime registers its definitions through the same broker. Generated bundles include the broker management entrypoint and can cold-start the same user daemon. They register embedded definitions in memory without writing generated configuration files. Raw programmatic existing-Chrome transport calls fail explicitly; use a daemon-backed runtime.

If a tool finishes and the subsequent schema lookup fails, the bridge still returns a result that has no `structuredContent`. For structured results, the bridge propagates the lookup error so it never guesses how to validate the output. The tool may already have run. Check its effects before retrying.

Generation's schema and automatic description discovery use the broker for keep-alive servers. The view-scoped `getServerMetadata` operation returns only instructions and server name/version/title from the retained connection; it uses the same alias authorization, HTTP cached-auth/OAuth policy, and Chrome authority checks as discovery. Tool filters still constrain advertisements and calls; they do not redact server-level metadata. No SDK client or transport crosses IPC. Raw `connect()` and interactive OAuth session overrides on the keep-alive wrapper fail explicitly instead of opening a second transport; non-keep-alive runtimes retain their local connection behavior. Generated templates and bundles embed the generating MCPorter version for their default MCP client identity, matching ordinary invocations of that version. Explicit custom client identities remain separate pooling inputs; existing Chrome requires the canonical MCPorter identity. Regenerate bundles when upgrading invoking clients.

`--log` and `--log-file` record bounded operation events. Status includes the redacted relay decision. Child diagnostics and provider log bodies are suppressed in the shared host to avoid credential or unrelated-session disclosure. Live cutover still requires upgraded clients, verified retirement, and operator validation.

## Relay authentication and protected child handoff

MCPorter selects Browser Relay Authentication v2 or listener-bound v3 from trusted OpenClaw discovery or the canonical Chrome definition. Current OpenClaw hosts keep using their existing authenticated v2 route. Updated hosts publish a schema-v1 descriptor that requires v3. MCPorter never selects v2 in response to a relay timeout, HTTP error, malformed reply, unauthenticated capability response or failed v3 proof. Hosts older than the supported v2 contract remain unsupported; the explicit legacy-bearer policy is unchanged.

The host-owned descriptor binds its durable non-secret owner, browser profile, credential fingerprint, and actual listener. MCPorter commits a monotonic protocol minimum in its protected per-user daemon state before connecting. Restarting or updating MCPorter, stopping the daemon, changing launchers, re-pairing, or rotating the relay key does not lower an established v3 requirement. Restore or update the same host if it was downgraded. A separately identified old host remains usable through v2.

The mode-`0600`, current-user relay key never enters an HTTP header, URL, WebSocket subprotocol, application frame, child command line, or child environment. MCPorter derives its non-secret `keyId`, connects once to a numeric loopback address, verifies the connected peer, and keeps that exact raw TCP socket from the HMAC challenge through completion, `/json/version`, and the `/cdp` WebSocket upgrade. It does not follow redirects, reconnect, re-resolve, or hand the key to the proxy. Only after both server proofs verify does MCPorter start a short-lived downstream proxy bound strictly to `127.0.0.1`; that proxy wraps the already-authenticated and already-upgraded socket rather than opening another upstream connection.

The same raw client supports the protocol's separate `json-list` flow: it authenticates one `/json/list` request on the retained socket, reads a bounded response, and closes instead of upgrading. Warm host cutover needs only the signed authentication acceptance and closes at that point, so the size of the accessible tab list cannot block migration.

Each downstream proxy retains the protections introduced for the child handoff: it gets a fresh 256-bit authorization bearer, MCPorter writes that ephemeral value to an exclusively created mode-`0600` file inside a mode-`0700` temporary directory, and only the protected file path reaches a Node preload through the child environment. The preload validates and consumes the file, removes the handoff variable, and appends `--wsHeaders` only to JavaScript's `process.argv`; the OS command line contains only the credential-free loopback WebSocket endpoint. The proxy accepts exactly one authorized downstream WebSocket, synthesizes that child's `101` response, and then bridges frames to the retained upstream socket. Losing either side retires the proxy and its authenticated connection.

Proxy loss also ends the associated MCP connection, even if its child process remains alive. If a dispatched call loses its response, calls already queued on that generation are refused. After checking the page, a new explicit request can retire that exact child through the existing serialized cleanup and create a fresh authenticated proxy and child. The interrupted call is never replayed; its browser action may already have happened. The one-use proxy port is never reopened. Ordinary MCP application errors leave a healthy connection intact.

The preload composes with existing `NODE_OPTIONS`, including MCPorter's separate Chrome compatibility preload. The proxy, handoff file, preload, and temporary directory are closed or removed on normal shutdown, setup failure, abort, and negotiation retry. On POSIX systems, ownership and permissions are checked before the handoff is consumed. On Windows, MCPorter creates the temporary directory atomically with a verified current-user-only ACL before its path exists; setup fails closed if that security descriptor cannot be established. Plaintext relay URLs remain limited to loopback, including custom URLs set with `MCPORTER_CHROME_DEVTOOLS_RELAY_URL`; remote HTTP relay targets and URLs containing credentials are rejected.

Choose shared Chrome routing with `chromeDevtoolsRelay` (or `chrome_devtools_relay`) on the canonical global server definition. Its `env` map may also set `MCPORTER_CHROME_DEVTOOLS_RELAY_POLICY`:

- `prefer` is the default. Under shared ownership it attempts the selected authenticated extension relay and fails with operator guidance if authentication or handoff fails. It never falls back to legacy relay authentication or direct auto-connect.
- `require` fails before any legacy auto-connect process is launched if the endpoint, credential, probe, authentication, extension connection, local proxy, or protected handoff is unavailable. Retries remain fail-closed.
- `off` disables relay probing and rewriting. The older `MCPORTER_DISABLE_CHROME_DEVTOOLS_RELAY=1` switch remains an alias for `off`.

```jsonc
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp@latest", "--autoConnect"],
      "lifecycle": "keep-alive",
      "chromeDevtoolsRelay": "require",
    },
  },
}
```

Update OpenClaw first to avoid a second CLI startup on older hosts. MCPorter requests `openclaw browser extension cdp --json --auth-version 3`. Only an explicit rejection of that option by an older CLI triggers a single retry with the original command. A new CLI can identify an older running relay. Upgrade that daemon to complete the transition. The update has no calendar deadline. An older connection continues to use v2 and does not have v3 protection.

If you set `MCPORTER_CHROME_DEVTOOLS_RELAY_URL`, MCPorter can still use that address with an older relay when the local CLI is missing, times out, exits unsuccessfully or uses a different credential. Matching host metadata upgrades that connection automatically. Once the connection requires v3, a CLI failure cannot switch it back to v2. Failed relay authentication never triggers a retry with an older protocol.

POSIX launches `openclaw` directly. Windows resolves an existing `openclaw.cmd` only from safe absolute `PATH` entries, rejects the current directory and command-expanding path bytes, then passes the quoted absolute shim plus constant arguments to a validated system `cmd.exe`. Process spawning always keeps `shell: false`; time and combined output are bounded, and timeout or overflow terminates the full Windows process tree through the validated system `taskkill.exe`. Discovery diagnostics never include stdout or stderr. MCPorter accepts the exact old v2 or schema-v1 v3 loopback CDP descriptor whose `keyId` matches the local relay credential. `MCPORTER_CHROME_DEVTOOLS_RELAY_URL` selects a transport endpoint; it does not select an authentication version. For an explicit different-port tunnel or another target, put the intended host’s exact `openclaw browser extension cdp --json --auth-version 3` output in `MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR`. An old descriptor also needs a stable, operator-chosen `MCPORTER_CHROME_DEVTOOLS_RELAY_OWNER` identifying that target. Obtain these values through the trusted host owner, never from the relay listener. When discovery is required, unavailable, timed-out, malformed, unsafe, or incompatible metadata returns `relay_discovery_failed` with a reason such as `discovery-timeout`. MCPorter does not guess port `18799`, probe another endpoint, or turn failed discovery into a browser-owner conflict. A later explicit call retries discovery; an established owner is retained and must still validate before dispatch. Relay control and OpenClaw discovery variables in a server definition's `env` map use the same placeholder resolution as its runtime transport and override process-level values for both routing and daemon identity.

By default each CLI launch gets 20 seconds, so discovery on an older CLI can take up to 40 seconds. If you set `MCPORTER_CHROME_DEVTOOLS_RELAY_TIMEOUT_MS` to a positive integer, both launches share that deadline, even if you set it to `20000`. MCPorter clamps the value to 100–30000 milliseconds. Missing or invalid values use the per-launch default. The authenticated `/json/version` probe has a separate timeout of 20 seconds or the configured value.

Credential discovery follows OpenClaw: `OPENCLAW_OAUTH_DIR` wins, then `OPENCLAW_STATE_DIR`; otherwise credentials live under the effective home in `.openclaw/credentials`, or `.openclaw-<profile>/credentials` for a validated non-default `OPENCLAW_PROFILE`. Explicit `OPENCLAW_HOME` takes precedence over `HOME` and `USERPROFILE`.

Relay ownership uses the shared effective-settings resolver: equivalent policy and timeout spellings, equivalent URLs, default profiles and fully overridden process inputs normalize consistently with routing. The retained identity includes the logical endpoint, credential directory, selected protocol and listener, host-owned descriptor, keyId and discovery/security inputs. When trusted discovery upgrades the same destination, key, listener and configuration from v2 to v3, the daemon finishes known in-flight Chrome calls, authenticates the new listener, retires only the old Chrome transport, and dispatches the waiting call once. The replacement uses that retained descriptor; later discovery cannot redirect its connection. An unknown outcome, including a lost response after dispatch, blocks automatic retirement and protocol cutover. A failed authentication probe leaves the retained owner intact; once the intended listener can authenticate, make a new explicit request. A changed credential, a different destination, or an unresolved unknown outcome during protocol cutover requires an explicit drain and restart. No operation is replayed. Unrelated MCP sessions remain open. Chrome requests revalidate retained credential/relay identity after leaving the serial queue and again after connection setup, immediately before dispatch. A request admitted before rotation or revocation but still queued is rejected before its MCP operation executes. Operations already executing cannot be retroactively revoked; this is a dispatch check, not atomic network revocation. The legacy per-config freshness/restart mechanism no longer applies.

Updating the CLI does not replace an already-running daemon. New Chrome clients check the authenticated daemon's relay identity version before registering a configuration view. If it predates listener-bound authentication, wait for active calls to finish, run `mcporter daemon stop`, and retry using the updated client. The next invocation starts the updated host. No browser operation is replayed across that cutover.

### Persistent relay settings and daemon restarts

For shared Chrome, shell exports of `MCPORTER_CHROME_DEVTOOLS_RELAY_URL`, `MCPORTER_CHROME_DEVTOOLS_RELAY_DESCRIPTOR`, `MCPORTER_CHROME_DEVTOOLS_RELAY_OWNER`, `MCPORTER_CHROME_DEVTOOLS_RELAY_TIMEOUT_MS`, relay policy, and `OPENCLAW_*` controls do not change an already-running daemon. At startup the daemon deliberately removes these inherited controls before resolving canonical Chrome configuration, so setting them on the launching call also does not configure a replacement daemon. This prevents whichever caller starts the shared host from changing its browser route.

Set persistent controls as literal values in the existing Chrome definition’s `env` map in `~/.mcporter/mcporter.json` (or `.jsonc` when no `.json` exists), alongside `chromeDevtoolsRelay: "require"`. The example above survives respawns from other shells and GUI clients. Keep the rest of the existing definition intact. Prefer metadata discovery; if an explicit endpoint is necessary, set `MCPORTER_CHROME_DEVTOOLS_RELAY_URL` there to its HTTP loopback base URL, for example `http://127.0.0.1:28799`, rather than a WebSocket `/cdp` URL. A shell-variable placeholder for these controls is unsuitable because that variable is removed from the canonical startup environment.

After a configuration change, wait for active calls to finish, run `mcporter daemon stop`, and confirm it succeeds before the next call. If stop refuses active calls, wait and retry it. The next invocation starts a host with the updated canonical configuration. A successful discovery of a genuinely changed endpoint or credential still requires explicit owner retirement; a discovery timeout alone does not.

Chrome auto-connect `list` and `call` commands default to a 300-second outer deadline. Initial setup can run five metadata discoveries and an authenticated relay probe, in addition to daemon readiness and MCP startup. The larger outer deadline accommodates these steps while preserving fresh ownership checks before dispatch. Other servers keep their 30-second list and 60-second call defaults. Explicit `--timeout`, `MCPORTER_LIST_TIMEOUT`, and `MCPORTER_CALL_TIMEOUT` values still win; choose enough time for the whole operation. This outer deadline is separate from the canonical per-step relay timeout.
