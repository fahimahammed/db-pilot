# Deploying dbpilot A–Z (beginner-friendly)

Goal: make `https://get-dbpilot.fahimahammed.tech` serve the installer, then
install the `dbpilot` CLI on a remote Ubuntu server with one audited command.

You will use **three machines**. Don't worry — two of them are tiny servers
you rent, and the third is the Mac you already have:

| # | Machine | What it is | What happens on it |
|---|---|---|---|
| M1 | **Your Mac** | The computer in front of you | You build the release files here |
| M2 | **Release host** | A tiny VPS that serves files | It hosts `install.sh` + the release tarball behind your domain |
| M3 | **Target server** | A fresh Ubuntu 24.04 VPS | `dbpilot` gets installed here |

Jargon cheat-sheet (you only need these):

- **VPS** — a small rented computer in the cloud. Providers: Hetzner,
  DigitalOcean, Linode, AWS Lightsail. A €4–6/mo box is plenty for both M2
  and M3 at this stage.
- **DNS** — the internet's phone book. It translates the human name
  `get-dbpilot.fahimahammed.tech` into the VPS's number (its IP address).
  You edit DNS where you bought the domain (Cloudflare, Namecheap, etc.).
- **A record** — one line in that phone book: "this name → this IPv4
  address". That's 90% of all DNS you will ever touch.
- **TLS / HTTPS / certificate** — the encryption that makes the `https://`
  trustworthy. You get a free certificate from Let's Encrypt using a tool
  called `certbot`. Without it, downloads can be intercepted.
- **SSH** — how you log into a VPS from your Mac's Terminal:
  `ssh user@server-ip`. A **key pair** (instead of a password) is both safer
  and required by most providers.
- **Tarball** — one `.tgz` file containing the compiled CLI. Think of it as
  a zip of exactly what gets installed — auditable, checksummable.
- **sha256 checksum** — a fingerprint of a file. If one byte changes, the
  fingerprint changes completely. You compare fingerprints to prove "the
  file I downloaded is byte-identical to the file I built".

---

## Step 0 — collect these 5 things first

Do not skip ahead; every later step assumes these exist.

- [ ] **0.1 — This repo on your Mac (M1), clean.**
  Open Terminal and run:
  ```sh
  cd /Users/fahimahammedfiroz/Projects/dbpilot
  git status --short
  ```
  **What you should see:** empty output (clean tree).
  **Why:** the release must come from a known commit. Uncommitted edits
  would ship invisible changes nobody reviewed.
  **If it's not clean:** `git stash` your work or commit it, then continue.

- [ ] **0.2 — Ability to edit DNS for `fahimahammed.tech`.**
  Log into wherever you bought/manager the domain (registrar or Cloudflare)
  and confirm you can see a "DNS records" page.
  **Why:** Step 2 creates the phone-book entry. Without this access, the
  domain can never point at your host.

- [ ] **0.3 — One VPS for the release host (M2). Any tiny Ubuntu box.**
  **Why:** it only serves 3 small static files — 1 vCPU / 1 GB RAM is
  plenty. Write down its public IPv4 address, e.g. `203.0.113.10`.
  (Call it `RELEASE_IP` in the steps below.)

- [ ] **0.4 — One VPS for the target server (M3): Ubuntu 24.04, amd64.**
  **Why 24.04 specifically:** it is dbpilot's first qualification lane —
  the only OS/version combination the project currently stands behind.
  Write down its public IPv4 (`TARGET_IP` below). 1 vCPU / 1 GB is fine
  for the CLI.
  **If your provider only offers 26.04:** stop — the CLI will install
  (with a warning) but nothing MongoDB-related is qualified there yet.

- [ ] **0.5 — SSH key access to both servers.**
  If you don't have a key yet:
  ```sh
  # on your Mac, once:
  ssh-keygen -t ed25519 -C "mac-to-vps"   # press Enter for defaults, set a passphrase
  cat ~/.ssh/id_ed25519.pub               # paste this into your provider's dashboard
  ```
  Then test:
  ```sh
  ssh root@RELEASE_IP   # or ssh ubuntu@RELEASE_IP, per provider
  ssh root@TARGET_IP
  ```
  **Why keys, not passwords:** passwords can be guessed by bots within
  hours of a server going online; keys can't. Most providers let you attach
  the key at creation time — prefer that over emailing passwords around.

Start a notes file (paper or text file) and record: today's date, the repo
commit hash (`git log --oneline -1`), both server IPs, and every checksum
you see. This becomes your release evidence — boring now, invaluable when
something breaks in 3 months.

---

## Step 1 — build the release on your Mac (M1)

**Why this step exists:** everything downstream (checksums, the installer,
the server) traces back to these exact files. Building from a green,
frozen-lockfile checkout means anyone rebuilding the same commit gets the
same bytes.

```sh
# 1a. Go to the project and confirm it's clean (repeat of 0.1 — cheap insurance).
cd /Users/fahimahammedfiroz/Projects/dbpilot
git status --short     # expect: empty
git log --oneline -1   # write this commit hash in your notes

# 1b. Install exact dependencies, then prove the code is healthy.
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test && pnpm build
```

**What just happened, line by line:**

- `pnpm install --frozen-lockfile` — installs the dependency versions
  recorded in `pnpm-lock.yaml`, refusing to silently resolve newer ones.
  ("Frozen" = reproducible: same commit → same libraries → same behavior.)
- `pnpm typecheck` — the TypeScript compiler checks every file for type
  errors without producing output. No output = pass.
- `pnpm test` — runs the 12 automated S01 tests (init, doctor, permissions,
  symlinks, concurrency…). Expect `12 passed`.
- `pnpm build` — compiles `src/` into `dist/`, which is what actually ships.

**If anything fails here: STOP.** Do not package a red build. Fix it, or
ask — shipping broken code to a server is how bad weeks start.

```sh
# 1c. Pack the distributable tarball (the shippable zip of the CLI).
VERSION=0.1.0
rm -rf /tmp/dbpilot-rel && mkdir -p /tmp/dbpilot-rel/$VERSION
pnpm pack --pack-destination /tmp/dbpilot-rel/$VERSION
```

**What `pnpm pack` does:** bundles the package the way npm would publish
it. Thanks to the `files` list in `package.json`, the tarball contains
only compiled `dist/**/*.js` plus docs — no source, no tests.

```sh
# 1d. Stage the release: installer + tarball + fingerprints.
cp install/install.sh /tmp/dbpilot-rel/$VERSION/
cp install/install.sh /tmp/dbpilot-rel/   # top-level copy = "latest"
(
  cd /tmp/dbpilot-rel/$VERSION
  sha256sum install.sh dbpilot-$VERSION.tgz > SHA256SUMS
)
cat /tmp/dbpilot-rel/$VERSION/SHA256SUMS   # ← copy these 2 lines into your notes
```

**Why `SHA256SUMS`:** this tiny text file is the trust anchor for the
whole deploy. Later, you (and the installer) compare every download against
it. The top-level `install.sh` copy is just convenience — the versioned
copy (`/0.1.0/install.sh`) is the immutable one that never changes.

```sh
# 1e. Look inside the box before you ship it.
tar tzf /tmp/dbpilot-rel/$VERSION/dbpilot-$VERSION.tgz
bash -n /tmp/dbpilot-rel/$VERSION/install.sh && echo "installer syntax OK"
```

**What to look for:** the `tar` listing should show only
`package/dist/...js`, `package.json`, readme files, and
`install/install.sh`. If you see `src/` or `tests/` in there, the
packaging config regressed — fix `package.json` → `files` before
continuing. `bash -n` only checks script syntax (no execution), catching
typos early and free.

---

## Step 2 — DNS: point your domain at the release host (M2)

**Why this step exists:** right now `get-dbpilot.fahimahammed.tech` means
nothing — no phone-book entry. You are about to create it, pointing at M2's
IP. Until this works, no URL in this guide will load, and that's expected.

### 2a. Find where your DNS lives

Your DNS is edited in **one** of these places — whichever you used last for
this domain:

- your **registrar** (where you bought `fahimahammed.tech`: Namecheap,
  Porkbun, GoDaddy…), section called "DNS", "Nameservers", or "Advanced DNS";
- or **Cloudflare** (if you moved the domain there), section "DNS" →
  "Records".

**How to tell:** if `dash.cloudflare.com` lists `fahimahammed.tech` as
active, edit there. Otherwise edit at the registrar. Editing in the wrong
place silently does nothing — this is the #1 beginner DNS mistake.

### 2b. Add the A record

Create a record with exactly these fields:

| Field | Value | Meaning |
|---|---|---|
| Type | `A` | "map a name to an IPv4 address" |
| Name / Host | `get-dbpilot` | Short name; the system appends `.fahimahammed.tech` → full name `get-dbpilot.fahimahammed.tech` |
| Value / Points to | `RELEASE_IP` (e.g. `203.0.113.10`) | Your M2 server's public IPv4 |
| TTL | `300` (seconds) | How long others may cache this. Low = mistakes fix fast. Raise to `3600` once everything works |

**Common traps:**

- Some panels want the full name `get-dbpilot.fahimahammed.tech` in the
  Name field; most want just `get-dbpilot`. If it shows you a preview like
  `get-dbpilot.fahimahammed.tech.fahimahammed.tech`, you used the full name
  where the short one belongs — trim it.
- Do **not** enable the orange-cloud "proxy" on Cloudflare yet if you plan
  to use certbot on M2 (proxy hides your server, which breaks the
  certificate challenge). Use "DNS only" (grey cloud) for now; you can
  proxy later once TLS works.
- There must be exactly **one** `A` record for this name. Two different IPs
  = browsers flip a coin per visit = maddening intermittent failures.

### 2c. Wait, then verify (from your Mac)

```sh
dig +short get-dbpilot.fahimahammed.tech
```

**What you should see:** your `RELEASE_IP`, alone on one line.
**Why `dig`:** dashboards say "saved" instantly; the real internet caches.
`dig` shows what resolvers actually answer *right now*.

- Empty output or the wrong IP → wait 5 minutes (your TTL) and retry.
  Still wrong after 15 min → you edited DNS in the wrong place (see 2a) or
  typo'd the IP.
- Correct IP → DNS is done. Note: `https://` will still fail until Step 3
  gives M2 its certificate — that is normal and expected.

---

## Step 3 — set up the release host M2 (one time)

SSH into M2. Every command below runs **on M2**, as root (or with `sudo`).

```sh
ssh root@RELEASE_IP
```

### 3a. Install the web server + certificate tool

```sh
apt-get update && apt-get install -y nginx certbot python3-certbot-nginx
```

**What these are:**

- `nginx` — serves your 3 static files. Deliberately boring: no apps, no
  database, nothing to hack beyond a file directory.
- `certbot` — fetches a free, publicly-trusted TLS certificate from Let's
  Encrypt and configures nginx to use it.
  **Why not self-signed:** your server (and `curl -fsSL`) would reject a
  self-signed cert, forcing `--insecure` — which deletes the very
  protection TLS exists for.

### 3b. Tell nginx what to serve

Create `/etc/nginx/sites-available/get-dbpilot` with this content
(`nano` or `cat > file <<'EOF'` both fine):

```nginx
server {
  listen 80;
  server_name get-dbpilot.fahimahammed.tech;
  root /var/www/get-dbpilot.fahimahammed.tech;
  location / { try_files $uri $uri/ =404; }
}
```

Then:

```sh
ln -s /etc/nginx/sites-available/get-dbpilot /etc/nginx/sites-enabled/
mkdir -p /var/www/get-dbpilot.fahimahammed.tech
nginx -t && systemctl reload nginx
```

**What this does:** any request for your domain is answered from that one
directory; anything not matching a real file gets a 404. No scripts run,
no uploads accepted — there's simply nothing to exploit.

### 3c. Get the TLS certificate (this is what makes `https://` real)

```sh
certbot --nginx -d get-dbpilot.fahimahammed.tech --redirect
```

**What happens:** certbot proves to Let's Encrypt that you control the
domain (it answers a challenge through nginx), gets a certificate valid
~90 days, installs it, sets up auto-renewal, and `--redirect` sends all
port-80 traffic to HTTPS.
**Why `--redirect` matters:** without it, someone on the network path
could intercept the *first* plain-HTTP request. Redirect-at-server plus the
HSTS header below means clients learn to never even try HTTP.

Add HSTS inside the `443` server block certbot created
(`/etc/nginx/sites-enabled/get-dbpilot`, near the other `add_header` lines
if any):

```nginx
add_header Strict-Transport-Security "max-age=31536000" always;
```

```sh
nginx -t && systemctl reload nginx
```

**What HSTS does:** tells every visitor "for the next year, refuse to talk
to this domain over plain HTTP, even if asked". It closes the downgrade
window after first contact.

**Verify from your Mac:**

```sh
curl -fsSI https://get-dbpilot.fahimahammed.tech/ | head -3
# expect: HTTP/2 404 (404 is GOOD here — server is up, directory is just empty)
```

404 means "TLS works, nginx works, no files yet". Anything about
certificates or connection refused means Step 3 needs attention before
continuing.

---

## Step 4 — publish the release files to M2

### 4a. Upload (from your Mac)

```sh
scp /tmp/dbpilot-rel/0.1.0/* root@RELEASE_IP:/var/www/get-dbpilot.fahimahammed.tech/0.1.0/
scp /tmp/dbpilot-rel/install.sh root@RELEASE_IP:/var/www/get-dbpilot.fahimahammed.tech/
```

**Why `scp` as root:** the web directory is root-owned so a compromised
web process could never rewrite your releases. Uploading is a deliberate
admin act, not something the server does to itself.

After this, these URLs exist (per version, immutable — never overwrite):

```
https://get-dbpilot.fahimahammed.tech/install.sh            # latest (moves each release)
https://get-dbpilot.fahimahammed.tech/0.1.0/install.sh      # pinned (frozen forever)
https://get-dbpilot.fahimahammed.tech/0.1.0/dbpilot-0.1.0.tgz
https://get-dbpilot.fahimahammed.tech/0.1.0/SHA256SUMS
```

### 4b. Verify exactly what the target server will see (from your Mac)

```sh
curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/SHA256SUMS
curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/install.sh -o /tmp/check-install.sh
sha256sum /tmp/check-install.sh
# compare this hash with /tmp/dbpilot-rel/0.1.0/SHA256SUMS from Step 1d — must match
```

**Why verify before touching any server:** this single check proves DNS,
TLS, and file integrity end-to-end. Hash mismatch here = compromised host
or corrupted upload = **do not proceed**. There is no "probably fine".

---

## Step 5 — prepare the target server M3

1. **Rent/confirm a fresh Ubuntu 24.04 `amd64` VPS.** Record its image name,
   region, and IP (`TARGET_IP`) in your notes.
   **Why fresh:** leftovers (an old node, a stray `/usr/local/bin/dbpilot`,
   someone's `~/.dbpilot`) would make every later verification meaningless.
   **Why 24.04 `amd64`:** the only OS/arch lane dbpilot currently stands
   behind. Anything else installs with warnings but is unqualified.
2. **Attach your SSH key at creation** (provider dashboard → "SSH keys").
   Prefer key-only login; disable password SSH if offered.
   **Why:** bots brute-force password SSH within hours of a server going
   online. Keys remove that entire attack class.
3. **Take a provider snapshot NOW, before installing anything.**
   **Why:** this is your time machine. Every "refusal leaves no trace"
   claim is checkable against it, and total rollback is one click.

```sh
# On M3, as your user:
ssh <you>@TARGET_IP
lsb_release -a   # expect: Ubuntu 24.04
uname -m         # expect: x86_64
sudo -v          # expect: no error (sudo works)
```

---

## Step 6 — install dbpilot on M3

Stay SSH'd into M3. Work as your **normal user**; use `sudo` only where
shown.

### 6a. Download first, read + verify, then run (recommended)

```sh
curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/install.sh -o /tmp/dbpilot-install.sh
curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/SHA256SUMS
sha256sum /tmp/dbpilot-install.sh
# compare with the SHA256SUMS output above — the install.sh lines must match
```

**Why download-first instead of `| sudo bash`:** you get to *read the
script* and *verify its fingerprint* before handing it root. Piped install
skips both. Use the pipe form only for throwaway experiments.

```sh
# Grab the tarball's fingerprint from the checksum file:
TARBALL_SHA=$(curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/SHA256SUMS \
  | awk '/dbpilot-0.1.0.tgz/ {print $1}')
echo "$TARBALL_SHA"   # a 64-character hex string; empty = you typo'd the URL

# Now install (tarball mode — see "why tarball" below):
sudo bash /tmp/dbpilot-install.sh \
  --tarball https://get-dbpilot.fahimahammed.tech/0.1.0/dbpilot-0.1.0.tgz \
  --checksum "$TARBALL_SHA" \
  --version 0.1.0
```

**Why tarball mode:** `dbpilot@0.1.0` is not on the npm registry yet
(namespace undecided), so plain `--version 0.1.0` would fail trying to
reach npm. The tarball URL + pinned sha256 removes npm from the trust path
entirely: the bytes installed are provably the bytes you built in Step 1.

**What the installer does now, in order:**

1. **Platform gate** — checks Ubuntu + `x64`/`arm64`, refuses anything else.
   *Why:* installing on an untested OS would produce behavior nobody
   qualified, which you'd mistake for supported.
2. **Node 26** — keeps going if `node --version` is `v26.x`, otherwise
   installs Node 26 LTS via apt (NodeSource).
   *Why:* the CLI requires Node `>=26 <27`; wrong Node = subtly wrong
   behavior, especially for SQLite later.
3. **Checksum + install** — re-verifies the tarball sha256, then
   `npm install -g` into `/usr/local`.
   *Why:* exact bytes, system-wide location, so every login finds the same
   binary.
4. **Self-verification** — `--version` must print `0.1.0`; `--help` must
   exit 0; a throwaway `init`+`doctor` runs in a temp directory (deleted
   after). *Why:* a broken install fails here, loudly, instead of at 2am.
5. **State-pollution guard** — if `~/.dbpilot` appeared during install, the
   script aborts as a bug. *Why:* installing software must never create
   operator state. `init` is your explicit next step, not the installer's.

Success looks like:

```
dbpilot-install: host: Ubuntu 24.04 (x64) — qualified lane.
dbpilot-install: node: v26.x.y — satisfies >=26 <27.
dbpilot-install: tarball checksum ok (sha256:...)
dbpilot-install: dbpilot --version 0.1.0 (tarball build)
dbpilot-install: isolated init+doctor check passed (temp dir, cleaned up).
dbpilot-install: state untouched: /home/<you>/.dbpilot (missing → missing).
dbpilot-install: installed. Next (as <you>, NOT as root ...):
dbpilot-install:   dbpilot init && dbpilot doctor
```

### 6b. The one-liner (throwaway experiments only)

```sh
curl -fsSL https://get-dbpilot.fahimahammed.tech/install.sh \
  | sudo bash -s -- --version 0.1.0 \
    --tarball https://get-dbpilot.fahimahammed.tech/0.1.0/dbpilot-0.1.0.tgz \
    --checksum "$TARBALL_SHA"
```

Identical behavior, minus the chance to read/verify the script first.

---

## Step 7 — create operator state (as yourself, NOT root)

```sh
dbpilot init
dbpilot doctor    # want: exit 0 + "healthy"
```

**Why not `sudo dbpilot init`:** exactly one runtime user owns
`~/.dbpilot`. Root-created state belongs to root; your user then can't read
it, and the CLI's ownership checks will refuse to run. Operate as the user
who will actually use dbpilot every day.

---

## Step 8 — verify and write down your evidence

```sh
sudo bash /tmp/dbpilot-install.sh --check   # read-only, expect exit 0
dbpilot --version                            # expect: 0.1.0
dbpilot doctor --output json                 # expect: one JSON object, healthy:true
```

Copy into your notes: version, commit hash, date (UTC), M3 image/region,
`node --version`, both checksums, what you ran, what you saw. This boring
list is your release evidence — it's what future upgrades and the
production qualification gate compare against.

---

## Step 9 — if something goes wrong (rollback)

| What happened | What to do | Why it works |
|---|---|---|
| Wrong CLI version, state untouched | `sudo bash install.sh --uninstall`, reinstall the good version, `doctor` must be healthy | Uninstall removes only the CLI; S01 state is version-independent |
| Downgrade across a schema change | Restore the `~/.dbpilot` backup you took before upgrading, then `doctor` | Old binaries reject newer schemas on purpose — they fail closed instead of silently migrating |
| Full retreat | `--uninstall`, then `rm -rf ~/.dbpilot` **only** if you truly abandon the state | State holds inventory + journal; deleting it is data loss, so it's never automatic |
| Server itself feels untrustworthy | Destroy it, reprovision from the Step-5 snapshot | Rebuild beats cleanup for anything you can't explain |

Keep the previous version's directory on M2 until the new one passes
`--check` + `doctor` on M3.

---

## Step 10 — next release (the repeat loop)

1. Bump `version` in `package.json`, commit, tag.
2. Repeat **Step 1** (build) and **Step 4** (publish into `/0.2.0/`, refresh
   top-level `install.sh`). Never edit a published version directory.
3. On M3: snapshot first (`cp -r ~/.dbpilot /tmp/dbpilot-backup`), install
   the new version, `--check`, `doctor`. Any failure → Step 9.
4. After npm publish (namespace decided): registry mode works and
   `--version x.y.z` alone suffices — no `--tarball` needed.

---

## Troubleshooting (symptom → cause → fix)

| You see | It means | Do this |
|---|---|---|
| `curl: (6) Could not resolve host` | DNS missing/wrong | `dig +short get-dbpilot.fahimahammed.tech` — must print M2's IP. Wrong/empty → recheck Step 2 (right panel? short name? single record? TTL wait?) |
| `curl: (60) SSL certificate problem` | No/mismatched cert | Re-run certbot on M2; `server_name` must match the domain exactly |
| `HTTP 404` on `/install.sh` | File not uploaded / wrong path | `ls /var/www/get-dbpilot.fahimahammed.tech/` on M2; re-run Step 4a |
| `unsupported host ... Refusing` | Not Ubuntu, or OS unreadable | Use Ubuntu 24.04 (Step 5); override only for throwaways |
| `cannot resolve 'dbpilot@x.y.z' from the registry` | Registry mode used pre-publish | Use tarball mode (Step 6a) |
| `checksum mismatch for tarball` | Corrupt download or pasted hash wrong | Re-download; re-copy from `SHA256SUMS`. Never skip the check to "fix" it |
| `verification failed: 'dbpilot' not on PATH` | Custom `--prefix` not on PATH | `export PATH="$PREFIX/bin:$PATH"` or reinstall to default `/usr/local` |
| `doctor` exit 8 after install | State missing/corrupt/wrong owner | `dbpilot init` as your user (Step 7); `ls -la ~/.dbpilot` to check ownership |
| Page loads but `dig` shows old IP | Cached DNS | Wait out the old TTL; `dig` again. Patience, not re-editing |

---

## The whole deploy as copy-paste (after Steps 0, 2, 3 exist)

```sh
# ===== M1 Mac: build (Step 1) =====
cd /Users/fahimahammedfiroz/Projects/dbpilot
git status --short && git log --oneline -1
pnpm install --frozen-lockfile && pnpm typecheck && pnpm test && pnpm build
VERSION=0.1.0
rm -rf /tmp/dbpilot-rel && mkdir -p /tmp/dbpilot-rel/$VERSION
pnpm pack --pack-destination /tmp/dbpilot-rel/$VERSION
cp install/install.sh /tmp/dbpilot-rel/$VERSION/ && cp install/install.sh /tmp/dbpilot-rel/
(cd /tmp/dbpilot-rel/$VERSION && sha256sum install.sh dbpilot-$VERSION.tgz > SHA256SUMS)

# ===== M1 Mac: publish to M2 (Step 4) =====
scp /tmp/dbpilot-rel/0.1.0/* root@RELEASE_IP:/var/www/get-dbpilot.fahimahammed.tech/0.1.0/
scp /tmp/dbpilot-rel/install.sh root@RELEASE_IP:/var/www/get-dbpilot.fahimahammed.tech/
curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/SHA256SUMS

# ===== M3 target server: install (Steps 6–8) =====
curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/install.sh -o /tmp/dbpilot-install.sh
curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/SHA256SUMS
sha256sum /tmp/dbpilot-install.sh   # compare with SHA256SUMS!
TARBALL_SHA=$(curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/SHA256SUMS | awk '/dbpilot-0.1.0.tgz/ {print $1}')
sudo bash /tmp/dbpilot-install.sh --tarball https://get-dbpilot.fahimahammed.tech/0.1.0/dbpilot-0.1.0.tgz --checksum "$TARBALL_SHA" --version 0.1.0
sudo bash /tmp/dbpilot-install.sh --check
dbpilot init && dbpilot doctor
```
