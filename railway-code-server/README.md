# VS Code (code-server) on Railway

Deploy [code-server](https://coder.com/) — VS Code in the browser — on
[Railway](https://railway.com) with **full persistence** and all the common
dev toolchains baked in (node, npm, yarn, pnpm, bun, python3, pip, uv, poetry,
hatch, go, rust/cargo, git-lfs, jq, htop, nano, vim ...).

## Why this exists

The previous attempt failed to build. Three distinct bugs were found and fixed,
each validated against the official tool docs:

1. **npm 11+ blocks install scripts by default.** The old Dockerfile ran
   `npm install -g bun`; npm never ran bun's `postinstall` (which builds the
   binary), leaving `chmod` on a dangling symlink → build failure. Fix: keep
   corepack/yarn/pnpm on npm with the `--allow-scripts=<pkg>` **equals syntax**
   (a bare `--allow-scripts <pkg>` makes npm consume `<pkg>` as the flag value
   and fail with `ENOENT <cwd>/package.json`).
2. **uv wasn't on PATH.** pipx installs to `~/.local/bin`, which a fresh
   non-interactive `RUN` shell doesn't put on PATH. Fix: install uv via its
   official standalone installer into `/usr/local/bin`; put poetry/hatch
   (pipx-managed) wrappers on the shared PATH too.
3. **Runtime user `abc` can't traverse `/root`.** The image drops privileges to
   user `abc` (UID 1000) via s6. Any toolchain symlink pointing INTO `/root`
   (rustup/cargo at `/root/.cargo`, bun at `/root/.bun`) would fail with
   permission denied at runtime. Fix: install shared tools under `/opt` and
   `/usr/local`, and `chmod -R a+rX` the rest.

A **fail-fast verification step** at the end of the `Dockerfile` runs every
tool's `--version` during the build, so a broken install fails the build
instead of surfacing later inside the running container.

## Files

| File | Purpose |
|------|---------|
| `Dockerfile` | Image with all toolchains + corrected npm installs |
| `docker-entrypoint.sh` | Bridges Railway UID/GID conventions to the image's s6 init |
| `clone-repo.sh` | Helper: clone/pull a repo into the persistent workspace |
| `railway.json` | Nixpacks/Railpack builder config override (port 8443) |

## Railway setup (once)

1. **Project** — create `code-server` (already exists).
2. **Service** — `code-server` (already exists; the current service has no source
   connected, which is why every deployment fails).
3. **Connect source**: in the service, set *Deploy from Local / CLI*, or run:
   ```bash
   railway link -s code-server
   railway up            # uploads ./ (this folder only)
   ```
4. **Volume (persistence)** — create a volume mounted at **`/config`**
   (this is where code-server keeps settings, the workspace, extensions and
   ssh keys). Size per your plan (Free: 0.5GB, Hobby: 5GB).
5. **Variables** — set at least:
   - `PASSWORD` — web GUI login (or `HASHED_PASSWORD`)
   - `SUDO_PASSWORD` — sudo in the integrated terminal
   - `DEFAULT_WORKSPACE=/config/workspace`
   - `TZ=Etc/UTC`
6. **Domain** — add `code-server.up.railway.app` or a custom domain → generates
   an HTTPS URL for the GUI.

## Direct outbound egress

The `code-server` container uses direct outbound networking. It does not create
an in-container SOCKS5 tunnel, HTTP→SOCKS bridge, or Privoxy listener.

```
Browser ──> Railway HTTPS ──> code-server
                                  │
                                  ├─ direct HTTPS/TCP egress ──> public services
                                  ├─ remote Docker SSH ──> 132.145.108.162:443
                                  └─ HyperAI SSH forward ──> HyperAI/Headroom
```

The Oracle/VPS SSH key has one retained purpose: `VPS_SSH_KEY` seeds the
`/root/.ssh/id_ed25519` and remote-Docker SSH configuration used by
`DOCKER_HOST=ssh://ubuntu@132.145.108.162:443`. It does not start autossh `-D`,
`ALL_PROXY`, `HTTP_PROXY`, or `HTTPS_PROXY` after this change.

The live Railway variables `ROUTE_ALL_THROUGH_VPS` and `REQUIRE_TUNNEL` are no
longer consumed by the entrypoint and may be removed. `VPS_SSH_KEY` is separate
and should remain for remote-Docker SSH.

### Variables

| Variable | Purpose |
|---|---|
| `VPS_SSH_KEY` | Private key for remote-Docker SSH to `132.145.108.162:443` |
| `DOCKER_HOST` | Default remote-Docker endpoint (normally `ssh://ubuntu@132.145.108.162:443`) |
| `PASSWORD` / `HASHED_PASSWORD` | Web GUI login |
| `SUDO_PASSWORD` | sudo in the integrated terminal |
| `DEFAULT_WORKSPACE` | `/config/workspace` |
| `TZ` | `Etc/UTC` |
| `EXTENSIONS_GALLERY` | JSON pointing code-server at the **standard Microsoft marketplace** so extensions install as native, auto-updating builds. The entrypoint patches the served `product.json` with this value. Set it to: `{"serviceUrl":"https://marketplace.visualstudio.com/_apis/public/gallery","itemUrl":"https://marketplace.visualstudio.com/items","publisherUrl":"https://marketplace.visualstudio.com/publishers","resourceUrlTemplate":"https://{publisher}.vscode-unpkg.net/{publisher}/{name}/{version}/{path}"}` |

### Verify direct egress

Proxy variables are explicitly unset at container start. A normal public-IP
check from the Railway shell should show direct Railway egress, not an AirVPN
exit:

```bash
railway ssh --service code-server \
  "env -u ALL_PROXY -u HTTP_PROXY -u HTTPS_PROXY -u NO_PROXY curl -fsS --max-time 25 https://api.ipify.org"
```

The external HyperLLM endpoint can be checked directly without a local proxy:

```bash
curl --noproxy '*' -fsS --max-time 15 http://140.238.139.20:18080/health
```

### Extensions & the standard marketplace

All extensions install as **native Microsoft marketplace builds** (not OpenVSX).
The entrypoint:
1. Purges stale `extensions.json` entries pointing at deleted dirs.
2. Installs `GitHub.copilot` (Copilot Chat is bundled in code-server).
3. Migrates legacy OpenVSX `-universal` builds to marketplace builds (one-time,
   marker-guarded) — they then auto-update like desktop.
4. Forces `extensions.autoUpdate` on via Machine settings.
5. Patches the served `product.json` with `EXTENSIONS_GALLERY` so the browser
   Extensions panel gets search/recommendations from the Microsoft marketplace.

Installs run as user `abc` (the runtime user) — installing as root leaves
root-owned dirs code-server can't register, which makes extensions vanish from
the UI.

## HyperAI LLM Integration (Headroom on Main RTX 5090 Box)

The container includes an **SSH tunnel to the HyperAI main box** (RTX 5090) for LLM access:

- **External route** (VS Code `chatLanguageModels.json`): `http://140.238.139.20:18080/v1/chat/completions` → VPS reverse tunnel → main box headroom `:8080` → reasoning_proxy `:8081` → llama-server `:8082`
- **Internal route** (BYOK via SSH tunnel): `127.0.0.1:18080` → SSH tunnel → main box `127.0.0.1:8080` (headroom) → same chain

Headroom runs on the **main RTX 5090 box** (migrated from the retired CPU sidecar box), exposed via the VPS reverse tunnel at `:18080`. The local SSH tunnel forwards to the main box's headroom proxy at `:8080`.

### Variables

| Variable | Purpose |
|---|---|
| `HYPERAI_SSH_HOST` | SSH host for the main box (default: `ssh.hyper.ai`) |
| `HYPERAI_SSH_USER` | SSH user (default: `root`) |
| `HYPERAI_SSH_KEY` | Private key for the tunnel (default: `/config/.ssh/salad_builder`) |
| `HYPERAI_SSH_PORT` | SSH port (set via env or `/config/.hyperai-ssh-port` cache) |
| `HYPERAI_LOCAL_PORT` | Local port for the tunnel (default: `18080`) |
| `HYPERAI_TUNNEL` | Set to `0` to disable the tunnel (default: `1`) |

The SSH port is re-randomized on every HyperAI container recreate. Resolution order: `HYPERAI_SSH_PORT` env → `/config/.hyperai-ssh-port` cache. **No port scanning** — it looks like an attack and gets throttled.

## After deploy

1. Open the generated `*.up.railway.app` URL, sign in with `PASSWORD`.
2. Everything you do — `/config/workspace` files, installed extensions,
   `~/.local/share/code-server` state, ssh keys — persists on the volume.
3. For GitHub auth, drop your ssh key into `/config/.ssh` in the terminal:
   ```bash
   git config --global user.name "you"
   git config --global user.email "you@example.com"
   ```
