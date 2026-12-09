# Fleet

My agent setup, dotfiles, encrypted secrets, and Docker services, shared across machines.

## Setup

Install mise, Git, GPG, pnpm, Perl, and Make, then make the GPG private key matching `secrets/.gpg-id` available on the machine.

```sh
cd ~/fleet
mise run bootstrap
```

Bootstrap installs tools, Pi dependencies, and agent configuration. It also installs dotfiles when enabled in `.fleetrc` and reconciles the opted-in Tether and browse user services. Compose services remain separate.

```sh
mise run update  # Refresh tools and configuration
mise run link    # Refresh agent configuration only
mise run check   # Check configuration and installed links
```

Python, fnox, and Stow are pinned in Fleet's local mise config. Agent CLIs, gopass, and [fuin](https://github.com/chanyeinthaw/fuin) are installed into mise's global config by the `tools` task. Stow builds from a checksum-verified GNU release; gopass uses upstream binaries for Linux and macOS. Neither requires Homebrew.

## Local settings

Copy `.fleetrc.example` to `.fleetrc`. This file is ignored by Git.

```toml
[author]
name = "Chan"

[agents]
cpa_url = "https://cpa1.p.si14.space"
cpa_secret = "agents/cpa1-api-key"

[dotfiles]
enabled = false

[tether]
enabled = false
```

These are the defaults. On a machine hosting CPA1, use `http://127.0.0.1:8320` instead. Supply the origin without `/v1`; Fleet adds it where needed.

Run `mise run link` after changing the author name or CPA URL. The secret helper reads the selected secret name when invoked. The author and CPA settings affect agents. JJ's identity lives in its encrypted config and is independent of `[author]`.

## Agents and skills

Fleet configures Pi, Codex, and Claude Code. Their sessions and caches stay in their own config directories. Fleet updates its settings in Codex's `config.toml` and Claude's `settings.json` while preserving other local settings.

Agents retrieve the CPA key through `~/.local/bin/fleet-fnox`, including when launched by T3 Code. No `CPA_API_KEY` export is needed. Claude uses CPA's Anthropic-compatible endpoint with `gpt-6.1-sol` by default.

Codex, Claude Code, and Pi connect directly over HTTP to Executor (`https://mcp.executor.sh/org/pinch/mcp`) and Cua Spaces (`https://cua-spaces.p.si14.space/mcp`). The `agents` fnox profile retrieves `EXECUTOR_PAT` (`agents/executor-pat`) and `CUA_MANAGER_TOKEN` (`services/cua/manager-token`) from gopass. Codex and Claude use `fleet-executor-headers` and `fleet-cua-headers`; Pi uses its MCP adapter's `--value` command token. Devin connects to both through `fleet-mcp-remote` (`mcp-remote@0.18.0` via Node.js 24.23.0) in `~/.config/devin/mcp_config.json`, since Devin does not support `headersHelper`. `mise run link` merges Fleet's MCP servers into Claude's user config, Pi's MCP config, and Devin's MCP config, preserving other servers and local state. Restart agent sessions after linking to load MCP changes.

`prompts/agents/catalog.yaml` controls the order of shared instructions. The `harness` and `computers` sections select instructions for each agent and point to its global computer reference file.

Codex and Claude share these subagent roles:

| Role | Job | Model | Effort |
| --- | --- | --- | --- |
| `explorer` | Investigate without editing | GPT-6 Luna | xhigh |
| `reviewer` | Review without editing | GPT-6.1 Sol | low |
| `worker` | Implement scoped changes | GPT-6 Luna | xhigh |
| `uiux` | Build UI or audit usability and accessibility | `ocg/glm-5.3-flash` | xhigh |

CPA's `opencode-session` plugin v0.1.7 or newer derives OCG routing headers from session metadata. Clients do not need a hardcoded session header.

Skills select their agents through `SKILL.md` frontmatter:

```yaml
metadata:
  harness: [pi, codex, claude]
```

Supported values are `pi`, `codex`, `claude`, and `opencode`. Skills without this metadata are skipped. `mise run link` adds and removes links to match it.

Claude reads project `AGENTS.md` files directly. Fleet's Claude plugin also lists project skills under `.agents/skills/` at session start. They are available to the agent without becoming slash commands.

Wayfinder and its companion skills come from [mattpocock/skills](https://github.com/mattpocock/skills/tree/d81f3a183412e71a5b1e84ca21bc1a35eea03a60), with Fleet's metadata added. The MIT license is in `prompts/skills/MATT-POCOCK-LICENSE`. Run `/setup-matt-pocock-skills` in a project before using `/wayfinder`, `/to-spec`, or `/to-tickets`.

## Private skills

Selected skills live in GPG-encrypted ZIP archives under `secrets/skills/`. Fleet uses the recipients in `secrets/.gpg-id` and verifies decryption before replacing each archive. Their local directories under `prompts/skills/` are ignored by Git. Archives include scripts, reference files, and executable permissions.

`mise run link` restores private skills before linking them into the harnesses. Bootstrap and update first check access to the encrypted skills and enabled dotfiles archive. GPG opens pinentry if the key is locked, then Fleet continues. To run this check separately, use `mise run secrets:unlock`. Fleet sets pinentry to the host's `pinentry-curses`, so passphrase prompts stay in the terminal on Linux and macOS. Existing local copies that differ from an archive are backed up under `${XDG_STATE_HOME:-$HOME/.local/state}/fleet/private-skill-backups` before replacement.

After editing a private skill, run `mise run skills:sync` before linking or updating Fleet. Pass a skill name to sync just that skill, for example `mise run skills:sync -- gairoushi-exam-action`. Commit the updated encrypted archives. `mise run check` verifies local copies against their archives.

Encrypting a previously tracked skill does not remove its plaintext from earlier Git commits.

## Secrets

[gopass](https://www.gopass.pw/) reads the GPG-encrypted store in `secrets/`. Bootstrap, update, and `mise run tools` configure this checkout as its root store.

```sh
gopass ls
gopass insert api/example
gopass insert --multiline example/ssh-key
gopass config mounts.path
```

Pipe secrets into the command that needs them rather than printing them:

```sh
gopass show --noparsing jp-mirai/jump-msb-stg.pem | ssh-add -
```

Fleet commits the encrypted files through its own Git repository. gopass uses its filesystem backend, with automatic sync and push disabled. Do not initialize a nested Git repository or run `gopass setup` over this store.

Secret names and recipient IDs are visible in Git. Old encrypted versions remain in history, so rotate compromised credentials at their provider. `secrets/gpg-private.asc.fuin` is the GPG private key, sealed with [fuin](https://github.com/chanyeinthaw/fuin) under a recovery phrase. Restore it with `fuin -d secrets/gpg-private.asc.fuin | gpg --import`.

### Fnox cache

Agent and service secrets are mapped in `fnox.toml`. Unlock GPG and warm all configured profiles with:

```sh
mise run secrets warm
mise run secrets -P agents daemon status
```

The `agents` profile exposes `agents/cpa1-api-key` as `CPA_API_KEY`. Add other mappings to `fnox.toml`; `warm` discovers profiles automatically. Fleet's adapter sends fnox's `pass` calls to gopass.

Each profile has an in-memory daemon cache with a 365-day idle timeout. GPG's one-hour passphrase timeout stays unchanged. After reboot or a daemon restart, warm the cache again. Screen lock does not clear it, and other processes running as your user can read cached secrets. Restart agent sessions after rotating credentials.

The launcher uses `/tmp` as its temporary-directory fallback so service and terminal launches use the same socket on macOS. `mise run check` reports fnox cache status and decrypts private skill archives to verify their local copies. Skills and dotfiles use GPG directly and require an unlocked key even when fnox is warm.

## Dotfiles

Enable dotfiles in `.fleetrc` to install them during bootstrap and update:

```toml
[dotfiles]
enabled = true
```

The whole `dotfiles/` directory is ignored by Git. Only its encrypted ZIP, `secrets/dotfiles.gpg`, is committed. Fleet creates the ZIP in memory, encrypts it for the recipients in `secrets/.gpg-id`, and verifies decryption before replacing the archive.

The directory is one Stow package, with no manifest:

```text
dotfiles/
  dot-aws/                config and credentials
  dot-config/jj/          config.toml
  dot-config/fleet/       shared shell config and completions
  dot-skm/                all SKM files
  dot-ssh/                config
  dot-sshed
```

Bootstrap/update decrypt the archive and run Stow with `--dotfiles --no-folding`. Files are private to your user. When a home file conflicts, Fleet backs it up and uses its own version. Backups live in `${XDG_STATE_HOME:-$HOME/.local/state}/fleet/dotfile-backups`; successful installs keep the latest three.

Edit the linked files or their copies in `dotfiles/`, then save them with:

```sh
mise run dotfiles:sync
```

Sync before bootstrap/update, since those commands restore the archived version. Commit the updated archive to share your edits. New files under `dotfiles/` are picked up automatically. AWS caches, SSH keys outside `.skm`, and other JJ files remain unmanaged unless added there.

Fleet adds a source block to `.bashrc` or `.zshrc` based on `SHELL`. Both load `~/.config/fleet/shell.sh`, which sources exports, common functions, aliases, and completions. Existing startup content is preserved; Omarchy startup stays in `.bashrc`. Disabling dotfile management skips future installs without removing links.

## Tether

[Tether](https://github.com/chanyeinthaw/tether) monitors Linux Wi-Fi through NetworkManager's D-Bus API, switches between saved profiles in priority order, and limits radio resets to three per outage. Connection attempts continue after resets are exhausted, so restarting the router does not require logging into the machine.

While on a healthy fallback, Tether checks for higher-priority networks once a minute. It switches back when a preferred network appears and passes its health checks. A failed attempt restores the previous fallback and delays further priority checks for five minutes. Configure these timings with `priority_check_interval` and `priority_retry_interval` in `config.json`.

Opt in per machine in the gitignored `.fleetrc`:

```toml
[dotfiles]
enabled = true

[tether]
enabled = true
```

Configure the interface and ordered UUID/SSID pairs in `dotfiles/dot-config/tether/config.json`. Wi-Fi passwords remain in saved NetworkManager profiles. Omit `state_file` to use `~/.local/state/tether/state.json`. Sync the encrypted archive before bootstrap/update, which restores the archived dotfiles:

```sh
mise run dotfiles:sync
mise run update
```

Bootstrap and update install the pinned, checksum-verified release from `scripts/tether/release.json`, install `~/.config/systemd/user/tether.service`, and enable/start it. They restart it only when the binary, configuration, or unit changed. An invalid configuration or failed candidate check prevents replacement of a running binary.

The first enabled run requires administrator authorization to install a root-owned Polkit rule for the invoking user and enable lingering. The rule permits NetworkManager connection control, Wi-Fi scans, and radio toggles without a desktop session. These permissions apply to that user beyond Tether's whitelist. Linux ping sockets need no capabilities; if the user's primary group is excluded from `net.ipv4.ping_group_range`, setup expands the existing range and persists it. Setup is recorded in local Fleet state, so unchanged updates do not request administrator access again.

Missing or `enabled = false` skips installation. If Fleet already manages the user unit, it stops and disables it while preserving the binary, configuration, recovery budget, and one-time system authorization. Other machines receive no system changes while disabled. Tether requires Linux; opting in on another OS fails with an explanation.

```sh
systemctl --user status tether.service
journalctl --user -u tether.service -f
cat ~/.local/state/tether/state.json
```

## Browse

Browse connects Fleet's agents to your existing Chrome profile through its [Chrome extension](https://chromewebstore.google.com/detail/mfnicocicmmlkpjnaffgihfjhdgjkdjg). Fleet installs browse v0.0.16 as a Linux systemd user service and configures its MCP server for Codex, Claude, and Pi.

Opt in per machine in `.fleetrc`:

```toml
[browse]
enabled = true
remote = true
```

```sh
mise run browse
```

Bootstrap and update also reconcile browse. `remote = false`, the default, binds to localhost. `remote = true` allows a browser on another computer to connect; use Tailscale because the extension uses unencrypted WebSockets. Fleet pins browse's version and disables automatic updates for its service and MCP clients.

For Chrome on Athena, install the extension in the `chan` browser profile. In its options, choose **Connect an agent on another computer**, enter `silicon:19988` as the relay address, and enter a fresh pairing code generated on Silicon:

```sh
browse pair
```

Each code works once and expires after ten minutes. Both computers must be connected to Tailscale. Restart agent sessions after enabling browse to load its MCP tools.

The current extension hardcodes `ws://`, so it cannot connect through a Pangolin HTTPS endpoint. No Pangolin resource is needed. The relay accepts only paired extension connections remotely; its HTTP control API and CDP remain local.

Set `enabled = false` and run `mise run browse` to stop and disable Fleet's relay and remove its MCP entries. The binary, pairings, and session data remain. MCP clients cannot automatically restart the disabled service.

```sh
browse status
systemctl --user status browse.service
journalctl --user -u browse.service -f
```

## Services

Docker with Compose is required on the service host. Service commands are separate from bootstrap/update:

```sh
mise run services:up
mise run services:down
mise run services:restart
mise run services:up -- cpa1
```

Use `up` to apply configuration or image changes. `restart` keeps the existing container configuration. `down` preserves bind-mounted data.

`services/compose.yaml` includes a file for each service. Bind-mounted data lives in `${XDG_DATA_HOME:-$HOME/.local/share}/fleet/services`, or `FLEET_SERVICES_DATA_DIR` when set. Cua's manager uses the Docker volume `fleet-services_cua-manager-home`.

| Service | Access |
| --- | --- |
| CPA1 | `127.0.0.1:8320`; override with `CPA1_PORT` |
| PostgreSQL | Compose network only |
| Newt | Pangolin site with host access to CPA1 |
| Blob-1 Sunday | Blob-1 execution node; dials `blob-1` on the Compose network |
| Docker-in-Docker | TLS on the private Compose network |
| Cua | Space list and viewers at `https://cua-spaces.p.si14.space`; management MCP at `/mcp` |

Secrets use separate fnox profiles. The launcher maps each profile's values to Compose variables and injects credentials at runtime. Warm the cache before service operations if GPG is locked.

### Cua Spaces

Open [Cua Spaces](https://cua-spaces.p.si14.space) and sign in with the management token stored in `services/cua/manager-token`. The browser session lasts eight hours. Select a Space to open its desktop. Cua issues short-lived viewer tickets automatically. The native viewer lists Spaces and opens their desktops; lifecycle management is available through MCP.

Pangolin resource `27331` provides HTTPS and routing only. Fleet site `26807` forwards it to `127.0.0.1:3212`. The manager authenticates MCP with `Authorization: Bearer <management-token>` and protects the Space list and ticket creation with the same token or a signed browser session cookie. Viewer RPCs and media use each Space's scoped Cua tickets. Pangolin SSO and access tokens are not used.

The manager runs entirely in Docker:

- `cua-spaces` runs the Cua daemon, native multi-Space viewer, and an authenticated HTTP MCP bridge. It uses the official Cua Spaces 0.9.4 Linux x64 CLI, with the release package verified by SHA-256.
- `cua-docker` is a dedicated Docker-in-Docker daemon. Only its private Unix socket is shared with the manager. It mounts no Silicon Docker socket and has no Docker API host port. Its aggregate limit is 8 CPUs and 16 GB of memory.
- The manager shares the dedicated daemon's network namespace so Cua can reach nested desktops through its loopback port mappings. Its daemon, viewer, and MCP transport listen only on internal loopback addresses.
- Manager state lives in `fleet-services_cua-manager-home`, mounted at `/data` in both containers so guest bind mounts resolve correctly. Nested images and containers live in the service data directory's `cua-docker` folder.

Spaces created through MCP run inside `cua-docker`. Each Space has its own desktop, focus, files, and Cua-generated credentials. Cua keeps those generated credentials in its persistent manager state.

Fleet's `agents` fnox profile caches `CUA_MANAGER_TOKEN` for `fleet-cua-headers` alongside the other agent secrets, while the `cua` profile supplies it to Compose. No access token is embedded in MCP configuration or process arguments. Do not mount the gopass store or GPG keys into guests.

To copy the management token for browser sign-in:

```sh
	gopass show --clip services/cua/manager-token
```

To start the manager and its dedicated Docker daemon on Silicon:

```sh
	mise run services:up -- --build cua-spaces
```

Agents can call `create_space`, `list_spaces`, `stop_space`, `start_space`, and `delete_space`. Use one Space per parallel task, and pass its ID to computer tools. Deleting a managed Space deletes its guest data.

The HTTP bridge uses `mcp-proxy@0.15.2`. The gateway adds authentication to the native viewer's list and ticket-minting routes; per-Space traffic remains ticket-authenticated. It does not patch the viewer JavaScript. Access logging is disabled on the gateway because media URLs contain credentials.

### Newt

Newt uses `fosrl/pangolin-cli`, endpoint `https://app.pangolin.net`, and site ID `p946mt1f12e3jgo`. Add its secret with the hidden prompt:

```sh
fnox -P newt set SITE_SECRET --provider gopass --key-name services/newt/site-secret
mise run services:up -- --no-recreate newt
```

Host networking on Silicon lets it reach the CPA1 and Cua localhost ports.

### Blob-1 Sunday

Blob-1 Sunday runs the `blob-1` image with `BLOB_1_MODE=node`. It dials the primary at `ws://blob-1:7878/ws/node` and serves bot tool calls in `~/.blob-1/workspaces`. Its node identity is in `~/.blob-1/node.toml`. Both live in the service data directory's `blob-1-sunday/home` folder. The container is capped at 4 vCPUs and 8 GB of memory and uses the shared Docker daemon. It needs no secrets. Set `BLOB_1_SUNDAY_TAILSCALE_AUTH_KEY` to join the tailnet as `blob-1-sunday`.

On first start, the node waits as pending. Accept it on Blob-1's Environments page or with `blob-1 environment accept <node-id> --name sunday` inside the `blob-1` container.

```sh
mise run services:up -- --build --no-deps blob-1-sunday
```

### Shared Docker daemon

Blob-1, Blob-1 Sunday, and future clients share the privileged `docker-in-docker` service. It exposes neither a host port nor Silicon's Docker socket.

Projects needing bind mounts should live in `/home/friday/workspaces` or `/home/friday/.friday`; both paths are shared with the daemon. Nested container ports belong to the sidecar, not Silicon.

Other clients join the `docker-in-docker` network, mount `docker-in-docker-certs` read-only at `/certs/client`, and set:

```sh
DOCKER_HOST=tcp://docker-in-docker:2376
DOCKER_TLS_VERIFY=1
DOCKER_CERT_PATH=/certs/client
```

Clients share containers and images. Mount any additional bind-mount directories into the daemon at the same paths.

## Repository layout

```text
agents/    Agent configuration and plugins
prompts/   Instructions, skills, and computer reference files
scripts/   Installation, secrets, dotfiles, and service commands
secrets/   Encrypted credentials and dotfile archive
services/  Compose definitions and container code
dotfiles/  Decrypted Stow package, ignored by Git
```
