---
summary: 'Single-user daemon, immutable configuration views, exclusive existing-Chrome ownership, and deliberate migration.'
read_when:
  - 'Configuring keep-alive servers, the daemon, serve mode, or Chrome DevTools'
---

# Single-user daemon

The daemon owns keep-alive MCP transports across ordinary CLI invocations. Its production locator is the OS account's home directory, under `.mcporter/daemon/user.sock`. Configuration filenames, working directories, HOME, and XDG overrides do not select another production daemon. The host starts without loading a caller's keep-alive list. Project idle settings do not shut down this shared host.

Clients resolve their own configuration and imports, then register an immutable view. Calls identify the daemon generation, opaque view handle, and local server alias. Replacing a configuration registers another view without replacing the host or disturbing calls already using the previous view. List and serve visibility are local to that view; the host checks tool filters again on direct calls. A client retains each captured view through registration, authenticated RPC setup, and operation settlement. Replacing definitions or closing the client waits for those captured operations before releasing their handles; later operations use the replacement view. Releasing a view or exiting a CLI does not close the shared transport. Abandoned views expire after 15 minutes; active requests retain their view. The host bounds views and transports and refuses excess registrations rather than retaining unlimited state.

Equivalent definitions share a connection independently of their aliases, descriptions, source filenames, and tool filters. Effective executable, ordered arguments, cwd, environment, protocol/client identity, HTTP options, and credential ownership remain part of connection identity. HTTP/authenticated aliases retain separate credential identities. Explicit environment values override inherited values before identity is computed. Environment maps travel with transport setup rather than being installed into the host's shared process environment. OAuth vaults, legacy caches, refresh locks, browser suppression, and timeouts are scoped to each connection's async context.

For generic stdio, inherited `PWD` is set to the actual child cwd and inherited shell nesting (`SHLVL`) is omitted; changing only the caller's directory or adding a shell launcher does not split a fixed launch context. Explicitly configured `PWD` or `SHLVL`, other environment values, executable/arguments and actual child cwd remain meaningful. HTTP aliases are a conservative exception to alias-independent pooling: each alias remains its existing credential owner, even when OAuth is inferred later and the URL/headers match. Such aliases use separate MCP sessions.

## Commands and status

```sh
mcporter daemon start
mcporter daemon status
mcporter daemon status --json
mcporter daemon stop
mcporter daemon restart
mcporter daemon migrate
```

`daemon <command> --help`, `-h`, or `help` prints usage before any daemon lifecycle action. Logging flag values that happen to be help tokens remain values.

Explicit starts and automatic launches report process creation failures immediately with the executable and OS error. After a successful spawn, clients wait up to 45 seconds for authenticated daemon readiness; a timeout includes `mcporter daemon start --foreground --log` guidance for diagnosing startup.

An orderly daemon socket EOF is a transport disconnect. `daemon stop` tolerates it when shutdown closes the connection before a reply. Other requests still report the disconnect without replaying the operation, and authentication or malformed-protocol errors remain failures.

Start the daemon with `--log-servers name,other-name` to log activity only for those caller-visible server aliases, even when multiple aliases share one retained connection. The filter applies to stdout and the log file. Plain `--log` logs activity for every alias; host-level shutdown diagnostics remain visible in either mode.

Status describes the global host. JSON includes `pid`, `protocolVersion`, `generation`, `views`, and `servers`. Each connection has a non-secret `connectionId`, `connectionGeneration`, `connected`, `activeCalls`, and `lastUsedAt`. `browserOwner`, when present, identifies its connection and state. Opaque connection identifiers deliberately do not reveal environment values, credentials, child arguments, or URLs. The socket is mode 0600 in an owner-only mode 0700 directory. Windows uses a user/namespace-specific named pipe and a protected, verified current-user-only directory ACL. Both platforms authenticate the host and client with fresh, connection-bound HMAC challenges before transmitting resolved configuration. An impostor listener cannot obtain the configuration. No key is sent over the socket or pipe.

`stop` refuses to close while calls remain active or retirement is already unverified, leaving admission open after these upfront refusals. Retry stop after those calls finish. Once shutdown starts retiring transports, admission stays closed if retirement fails. Ordinary clients never request a shared server restart in response to a failed call. Protocol errors and daemon-generation changes are returned to the caller; an uncertain request is not replayed against a replacement host.

If an idle configuration view expires, the client renews that same resolved configuration and retries the rejected operation once, only when the daemon confirms rejection before dispatch. Concurrent callers share the renewal. Configuration replacement or client release prevents replay. A replacement daemon can receive the retry only after a confirmed pre-dispatch rejection. Both client and daemon must support the renewal marker; older peers still return the expiry error.

Ordinary application errors and timeouts leave healthy connections intact. A timeout has an unknown outcome and is never replayed. After an HTTP rejection, the next explicit call reconnects the transport; the rejected request is never replayed, and its diagnostic includes the HTTP status. After a definitive transport close, the host retires the old transport and its owned process tree before creating a new connection generation. Concurrent callers serialize behind that reconnect. A retirement failure blocks replacement instead of allowing overlapping children.

Generic keep-alive transports honor `lifecycle.idleTimeoutMs` after all queued and active calls finish. Different idle policies use separate transports. Idle periods longer than the native timer limit (2,147,483,647 ms) retain their full configured deadline: the broker and host wait in bounded slices, recheck elapsed inactivity, and extend the deadline on activity. Blocked shutdowns do not spin on an expired deadline. Expiry retires the owned process tree; the next explicit call creates one new connection generation. Chrome owners stay retained across idle gaps. An unknown-outcome timeout also blocks automatic idle retirement until a definitive disconnect/recovery or deliberate operator stop. Status reports `servers[].idleTimeoutMs` and, when applicable, `idleBlocked` (`browser-owner` or `unknown-outcome`). The broker holds at most 256 transports. At that limit, before creating a new one, it retires the least recently used transport that has no queued or active call, already idle-retired ones and failed connects first; this can retire a quiet live session before its configured idle deadline, or one with no idle timeout at all. That caller's next call creates a new connection (and respawns a stdio child), so server-side session state may be lost. Below the limit, no capacity reclamation occurs. Chrome owners, unknown outcomes and failed retirements are never reclaimed, and `transport_limit` is returned only when no transport can be reclaimed: retry after active calls finish, and use `mcporter daemon stop` to drain transports if it persists.

Only `daemonIdleTimeoutMs` in the selected canonical user config controls automatic host shutdown. Project/explicit caller settings do not control it. The host may stop after the configured inactivity period only when no active calls, reserved Chrome owner, unknown outcomes or failed retirements remain. Status exposes the canonical `idleTimeoutMs` and `idleShutdownBlocked`. Explicit generic/test namespaces have no canonical-user idle authority; per-server idle expiry still applies there.

## Automatic daemon recovery

The next client operation automatically replaces a crashed or unresponsive managed daemon. No manual recovery command is required. This is demand-driven: an idle installation does not run a restart loop. Health probes have a separate short deadline; a slow MCP operation alone does not trigger daemon replacement.

Concurrent clients elect one recovery coordinator through a separate file lock. It rechecks health, revokes the old generation's admission, verifies retirement, reserves a new generation, and waits for authenticated readiness. A late old host cannot publish itself or admit new operations. A client waiting for the coordinator can wait up to 65 seconds; the elected coordinator has a 60-second budget checked between bounded steps. There are at most two launch attempts per recovery and three charged starts per rolling 60 seconds across clients. A clean shutdown resets the budget; repeated crashes do not. Startup, ownership or process-query failures return an error instead of starting overlapping owners or retrying indefinitely.

Recovery restores the caller's resolved definitions and creates new MCP sessions. It does not reattach old stdio sessions. Credential caches remain on disk. A call whose operation may have been sent fails without automatic replay: its side effect may already have happened. The caller must inspect the result before retrying. Only an unsent request or an explicitly marked rejection before dispatch can be submitted after recovery. There is no persistent operation journal or later notification to previous clients.

Process ownership is established before the daemon serves requests:

- Linux uses a transient `systemd --user` service with `KillMode=control-group`, `Type=exec`, and `Restart=no`. Recovery stops the verified generation's service and waits for its cgroup to empty. A functioning user manager is required for daemon/keep-alive mode, including `--foreground`; ordinary short-lived commands still work without systemd. Installing systemd without running its user manager is insufficient.
- macOS uses a private generation-specific launchd job with `AbandonProcessGroup=false`. Recovery verifies its private plist and stops the job. If descendants resist launchd's TERM cleanup, MCPorter checks kernel coalition membership and process versions before signalling them. Older macOS versions without PID-version-safe signalling can finish cooperative cleanup, but report manual retirement if descendants remain after the bounded grace period. Processes deliberately escaping the process group with `setsid` or `setpgid` are outside this containment contract.
- Windows uses Koffi to call Win32 inside the daemon, without a PowerShell guardian or persistent helper. The daemon holds the sole non-inheritable handle to a current-user-only Job Object with kill-on-close and no breakaway. Attachment completes before readiness. Ordinary descendants inherit the job. Recovery terminates the verified generation's job and waits for it to empty. Native setup or observation failures stop recovery instead of guessing ownership.

`daemon start --foreground` observes the same OS-managed daemon, forwards its output and exit status, and retires that exact generation on Ctrl-C. It does not bypass systemd/launchd. If another daemon is already running, start returns without attaching a new observer.

For managed launches, the initiating client transfers its startup environment through the existing authenticated local RPC before configuration/runtime initialization. Vault passwords stay out of service files, process arguments, lifecycle metadata, and MCP-child environments. A later client with conflicting vault settings must use the original settings or deliberately stop and restart the daemon.

During interactive OAuth, the daemon sends the authorization URL over the initiating request's authenticated connection. That client invokes the OS browser opener; the browser is outside the managed process tree. The callback listener, state/PKCE checks, and token exchange remain in the daemon. A daemon request with browser suppression fails promptly with authorization guidance. The existing direct `mcporter auth --no-browser` manual callback flow remains available. Background reconnects and disconnected callers cannot launch a hidden interactive browser.

A pre-upgrade daemon has no such containment record. Drain and stop it before upgrading all invoking clients and generated bundles. An already-crashed legacy daemon without verified ownership requires manual process inspection; the new recovery path does not infer ownership from its stale metadata. Existing Chrome and external HTTP servers remain external processes; recovery closes MCP connections, not those applications. A new Chrome connection can require another permission prompt.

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

`mcporter serve --stdio` and `mcporter serve --http <port>` register the caller's view. `--servers` selects visible aliases, and per-view filters constrain tool advertisements and calls. A generated keep-alive runtime registers its definitions through the same broker. Generated bundles include the broker management entrypoint and can cold-start the same user daemon. They register embedded definitions in memory without writing generated configuration files. Raw programmatic existing-Chrome transport calls fail explicitly; use a daemon-backed runtime.

Generation's schema and automatic description discovery use the broker for keep-alive servers. The view-scoped `getServerMetadata` operation returns only instructions and server name/version/title from the retained connection; it uses the same alias authorization, HTTP cached-auth/OAuth policy, and Chrome authority checks as discovery. Tool filters still constrain advertisements and calls; they do not redact server-level metadata. No SDK client or transport crosses IPC. Raw `connect()` and interactive OAuth session overrides on the keep-alive wrapper fail explicitly instead of opening a second transport; non-keep-alive runtimes retain their local connection behavior. Generated templates and bundles embed the generating MCPorter version for their default MCP client identity, matching ordinary invocations of that version. Explicit custom client identities remain separate pooling inputs; existing Chrome requires the canonical MCPorter identity. Regenerate bundles when upgrading invoking clients.

`--log` and `--log-file` record bounded operation events. Status includes the redacted relay decision. Child diagnostics and provider log bodies are suppressed in the shared host to avoid credential or unrelated-session disclosure. Live cutover still requires upgraded clients, verified retirement, and operator validation.

## Relay authentication and protected child handoff

MCPorter requires an OpenClaw relay that implements **Browser Relay Authentication v2**, including the connection-bound challenge, completion, authenticated `/json/version`, and same-connection `/cdp` upgrade sequence. An older OpenClaw relay is unsupported: `require` and shared-owner `prefer` fail with `unsupported-auth`; neither launches the original Chrome `--autoConnect` path. MCPorter never retries an old Bearer, Basic, or raw-token relay handshake, even when the v2 endpoint returns `404`, `401`, or `426`, a proof fails, or the handshake times out. During OpenClaw's dual-stack migration window, legacy acceptance exists only for older clients; current MCPorter always uses v2.

The mode-`0600`, current-user relay key never enters an HTTP header, URL, WebSocket subprotocol, application frame, child command line, or child environment. MCPorter derives its non-secret `keyId`, connects once to a numeric loopback address, verifies the connected peer, and keeps that exact raw TCP socket from the HMAC challenge through completion, `/json/version`, and the `/cdp` WebSocket upgrade. It does not follow redirects, reconnect, re-resolve, or hand the key to the proxy. Only after both server proofs verify does MCPorter start a short-lived downstream proxy bound strictly to `127.0.0.1`; that proxy wraps the already-authenticated and already-upgraded socket rather than opening another upstream connection.

The same raw client supports the protocol's separate `json-list` flow: it authenticates one `/json/list` request on the retained socket, reads a bounded response, and closes instead of upgrading.

Each downstream proxy retains the protections introduced for the child handoff: it gets a fresh 256-bit authorization bearer, MCPorter writes that ephemeral value to an exclusively created mode-`0600` file inside a mode-`0700` temporary directory, and only the protected file path reaches a Node preload through the child environment. The preload validates and consumes the file, removes the handoff variable, and appends `--wsHeaders` only to JavaScript's `process.argv`; the OS command line contains only the credential-free loopback WebSocket endpoint. The proxy accepts exactly one authorized downstream WebSocket, synthesizes that child's `101` response, and then bridges frames to the retained upstream socket. Losing either side retires the proxy and its authenticated connection.

Proxy loss also ends the associated MCP connection, even if its child process remains alive. The daemon retires that exact child through its existing serialized cleanup before the next explicit request creates a fresh authenticated proxy and child. An interrupted call is returned as a failure and is never replayed; its browser action may already have happened, so check the page before repeating it. The one-use proxy port is never reopened. Ordinary MCP application errors leave a healthy connection intact.

The preload composes with existing `NODE_OPTIONS`, including MCPorter's separate Chrome compatibility preload. The proxy, handoff file, preload, and temporary directory are closed or removed on normal shutdown, setup failure, abort, and negotiation retry. On POSIX systems, ownership and permissions are checked before the handoff is consumed. On Windows, MCPorter creates the temporary directory atomically with a verified current-user-only ACL before its path exists; setup fails closed if that security descriptor cannot be established. Plaintext relay URLs remain limited to loopback, including custom URLs set with `MCPORTER_CHROME_DEVTOOLS_RELAY_URL`; remote HTTP relay targets and URLs containing credentials are rejected.

Choose shared Chrome routing with `chromeDevtoolsRelay` (or `chrome_devtools_relay`) on the canonical global server definition. Its `env` map may also set `MCPORTER_CHROME_DEVTOOLS_RELAY_POLICY`:

- `prefer` is the default. Under shared ownership it attempts the v2 extension relay and fails with operator guidance if authentication or handoff fails. It never falls back to legacy relay authentication or direct auto-connect.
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
      "env": { "MCPORTER_CHROME_DEVTOOLS_RELAY_TIMEOUT_MS": "20000" },
    },
  },
}
```

Before probing, MCPorter runs the non-secret `openclaw browser extension cdp --json` metadata command without the legacy-bearer option. POSIX launches `openclaw` directly. Windows resolves an existing `openclaw.cmd` only from safe absolute `PATH` entries, rejects the current directory and command-expanding path bytes, then passes the quoted absolute shim plus constant arguments to a validated system `cmd.exe`. Process spawning always keeps `shell: false`; time and combined output are bounded, and timeout or overflow terminates the full Windows process tree through the validated system `taskkill.exe`. Discovery diagnostics never include stdout or stderr. MCPorter accepts only the exact loopback Browser Relay Authentication v2 CDP contract whose `keyId` matches the local relay credential. An explicit nonempty `MCPORTER_CHROME_DEVTOOLS_RELAY_URL` remains authoritative and skips metadata discovery; unavailable, timed-out, malformed, unsafe, or incompatible metadata returns `relay_discovery_failed` with a reason such as `discovery-timeout`. MCPorter does not guess port `18799`, probe another endpoint, or turn failed discovery into a browser-owner conflict. A later explicit call retries discovery; an established owner is retained and must still validate before dispatch. Relay control and OpenClaw discovery variables in a server definition's `env` map use the same placeholder resolution as its runtime transport and override process-level values for both routing and daemon identity.

Metadata discovery and the authenticated `/json/version` probe each use the relay timeout, which is 20 seconds by default to accommodate OpenClaw CLI cold starts. `MCPORTER_CHROME_DEVTOOLS_RELAY_TIMEOUT_MS` accepts milliseconds, clamped to 100–30000; unset, zero, non-integer, and otherwise invalid values use 20000. Credential discovery follows OpenClaw: `OPENCLAW_OAUTH_DIR` wins, then `OPENCLAW_STATE_DIR`; otherwise credentials live under the effective home in `.openclaw/credentials`, or `.openclaw-<profile>/credentials` for a validated non-default `OPENCLAW_PROFILE`. Explicit `OPENCLAW_HOME` takes precedence over `HOME` and `USERPROFILE`.

Relay ownership uses the shared effective-settings resolver: policy/default timeout spellings, equivalent URLs, default profiles and fully overridden process inputs normalize consistently with routing. The retained identity includes the logical endpoint, credential directory, v2 protocol marker, keyId and discovery/security inputs. Key rotation or changed discovery identity returns an owner conflict; it never replaces the host automatically. Chrome requests revalidate retained credential/relay identity after leaving the serial queue and again after connection setup, immediately before dispatch. A request admitted before rotation or revocation but still queued is rejected before its MCP operation executes. Operations already executing cannot be retroactively revoked; this is a dispatch check, not atomic network revocation. The legacy per-config freshness/restart mechanism no longer applies.

### Persistent relay settings and daemon restarts

For shared Chrome, shell exports of `MCPORTER_CHROME_DEVTOOLS_RELAY_URL`, `MCPORTER_CHROME_DEVTOOLS_RELAY_TIMEOUT_MS`, relay policy, and `OPENCLAW_*` controls do not change an already-running daemon. At startup the daemon deliberately removes these inherited controls before resolving canonical Chrome configuration, so setting them on the launching call also does not configure a replacement daemon. This prevents whichever caller starts the shared host from changing its browser route.

Set persistent controls as literal values in the existing Chrome definition’s `env` map in `~/.mcporter/mcporter.json` (or `.jsonc` when no `.json` exists), alongside `chromeDevtoolsRelay: "require"`. The example above survives respawns from other shells and GUI clients. Keep the rest of the existing definition intact. Prefer metadata discovery; if an explicit endpoint is necessary, set `MCPORTER_CHROME_DEVTOOLS_RELAY_URL` there to its HTTP loopback base URL, for example `http://127.0.0.1:28799`, rather than a WebSocket `/cdp` URL. A shell-variable placeholder for these controls is unsuitable because that variable is removed from the canonical startup environment.

After a configuration change, wait for active calls to finish, run `mcporter daemon stop`, and confirm it succeeds before the next call. If stop refuses active calls, wait and retry it. The next invocation starts a host with the updated canonical configuration. A successful discovery of a genuinely changed endpoint or credential still requires explicit owner retirement; a discovery timeout alone does not.

Chrome auto-connect `list` and `call` commands default to a 300-second outer deadline. The initial flow can run five separate metadata discoveries plus an authenticated relay probe, each with a maximum 30-second budget, in addition to daemon readiness and MCP startup. The larger outer deadline accommodates these steps while preserving fresh ownership checks before dispatch. Other servers keep their 30-second list and 60-second call defaults. Explicit `--timeout`, `MCPORTER_LIST_TIMEOUT`, and `MCPORTER_CALL_TIMEOUT` values still win; choose enough time for the whole operation. This outer deadline is separate from the canonical per-step relay timeout.
