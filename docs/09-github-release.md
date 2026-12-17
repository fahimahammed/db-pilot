# 9. Releasing dbpilot through GitHub

How a new dbpilot version gets built, signed and published, and how controllers pick it up. Do the **one-time setup** once. After that, a release is one tag.

> **Status.** The workflows and scripts are tested, but a release has never run on GitHub or been installed on a real VPS. Make the first release a test one (see [First release](#first-release-a-dry-run)).

## How it works

```
git tag v1.2.0  ->  GitHub Actions "Release"  ->  checks  ->  build on Ubuntu  ->  sign  ->  GitHub Release
                    (needs approval)             typecheck,    dbpilot + Node.js   Ed25519    files + install.sh
                                                 tests, audit  + SBOM + manifest
```

- Only a tag like `v1.2.0` starts a release. Pushing code never publishes anything.
- The private signing key exists only as a GitHub secret. Controllers trust the matching **public** key, `release-key.pem`, which is part of every release and of `install.sh`.
- A release holds the program, its own Node.js, `manifest.json` (SHA-256 and size of every file), `manifest.sig`, `sbom.json` and `install.sh`.
- Installing and updating check the signature and every file before anything changes.

## One-time setup

### 1. Make the signing key

On your PC, with the project checked out. Choose a path **outside** the repository:

```bash
pnpm install --frozen-lockfile
mkdir -p -m 700 ~/secure
node scripts/signing-key.ts ~/secure/dbpilot-release.key
```

The script does not create the folder, so make it first. If you see `ENOENT`, the folder is missing.

This writes the private key to that path (it never overwrites one) and the public key to `release-key.pem` in the repository.

- Copy the private key into your password manager and keep an offline copy. **If you lose it, no controller can verify a new release.** Controllers then need a manual reinstall.
- Never commit the private key.
- Commit `release-key.pem` through a pull request.

### 2. Protect the key in GitHub

In the repository on GitHub:

1. **Settings, Environments, New environment**, name it exactly `release`.
2. Turn on **Required reviewers** and add yourself and one other person if you can. Every release then waits for an approval.
3. Under **Deployment branches and tags**, choose **Selected branches and tags** and add the tag pattern `v*`.
4. Under **Environment secrets**, add `RELEASE_SIGNING_KEY` with the full contents of the private key file, including the `BEGIN` and `END` lines.

Put the secret on the environment, not on the repository, so that only the release job can read it.

### 3. Protect `main` and tags

1. **Settings, Rules, New ruleset** for the branch `main`: require a pull request, require the **CI** check to pass, block force pushes.
2. A second ruleset for tags matching `v*`: restrict who can create them, block deletion and updates. A published version must never be moved.

### 4. Check Actions

Under **Settings, Actions, General**, allow actions and set **Workflow permissions** to read only. The release workflow asks for write access to contents on its own.

## Make a release

1. **Merge everything** you want in the release into `main`. Wait for the **CI** check to be green.
2. **Choose the version** as `MAJOR.MINOR.PATCH`:

   | Change | Bump |
   |---|---|
   | Fixes only | patch, `1.2.0` to `1.2.1` |
   | New features, nothing breaks | minor, `1.2.0` to `1.3.0` |
   | A change that needs manual steps | major, `1.2.0` to `2.0.0` |

   Controllers only update to a **higher** version, so pick a number you have never used.
3. **Tag and push** from an up-to-date `main`:

   ```bash
   git checkout main && git pull --ff-only
   git tag -a v1.2.0 -m "dbpilot 1.2.0"
   git push origin v1.2.0
   ```

4. **Approve the run.** Open the **Actions** tab, select the **Release** run and choose **Review deployments**, then approve `release`.
5. The job runs typecheck, all tests and `pnpm audit`, downloads Node.js and checks it against its published checksum, builds on Ubuntu 24.04 x64, signs, and creates the GitHub Release with every file. It takes about 10 to 30 minutes.
6. **Check the result** on the **Releases** page. It must list:

   | File | Purpose |
   |---|---|
   | `dbpilot-1.2.0-linux-x64.tar.gz` | The program |
   | `node-v26.13.0-linux-x64.tar.xz` | The Node.js it runs on |
   | `manifest.json`, `manifest.sig` | The signed list of files |
   | `sbom.json` | The list of everything inside (CycloneDX) |
   | `install.sh` | The installer for new servers |

If a check fails, nothing is published. Fix the problem on `main`, then make a **new** version. Do not move or reuse a tag.

## Verify a release before you trust it

On a throwaway Ubuntu 24.04 VPS, never your production control server:

```bash
v=1.2.0
curl -fLO "https://github.com/fahimahammed/db-pilot/releases/download/v$v/install.sh"
sudo sh install.sh --domain test.example.com "$v"
```

Then open the console, enter the setup code and look at **Users**: it shows the installed version. Also compare the public key the installer trusts with the one in the repository:

```bash
grep -A1 "RELEASE_KEY=" install.sh
cat release-key.pem          # from the tagged commit
```

## How controllers get the release

| Controller | What happens |
|---|---|
| New server | `install.sh` from the release page, as in the [README](../README.md#3-install-dbpilot-on-the-control-server) |
| Existing, from the console | **Users**, then **Update dbpilot**. Only an owner signed in to the console can do it, not an API token |
| Existing, from a terminal | `sudo dbpilot-update 1.2.0` |

The updater downloads the manifest, checks the signature, checks the version is newer, downloads and checks every file, stops dbpilot, copies the database, switches to the new release and waits up to 90 seconds for `/api/health`. If anything fails after the stop, it goes back to the old release and restores the database copy. It keeps the current release and two older ones.

Roll out like this: update a test controller first, then production. Update in the middle of a quiet period, because the console is unavailable for a short time. MongoDB keeps running.

## If something goes wrong

| Problem | What to do |
|---|---|
| The Release run waits forever | It waits for the `release` approval. Open the run and approve it |
| "This private key does not belong to release-key.pem" | The secret is a different key from the committed public key. Fix the secret, or commit the matching public key, then push a new tag |
| The release job fails after the checks | Read its log. Nothing was published. Fix on `main` and tag the next version |
| A bad release is already published | Delete the GitHub Release to stop new installs, and release the **next** version with the fix. Controllers that already updated stay on it until they update again. Never delete or move the tag |
| The private key is leaked | Treat every release as untrusted. Make a new key, commit the new `release-key.pem`, and reinstall controllers by hand, because the old trusted key cannot sign the change. Rotate `RELEASE_SIGNING_KEY` |
| The private key is lost | Same as above, without the leak |
| A controller does not start after an update | It goes back by itself. Read `journalctl --unit dbpilot.service` and `/var/lib/dbpilot-update` for the result |

## First release: a dry run

1. Do the one-time setup above.
2. Tag `v0.1.0` and approve the run.
3. Install it on a throwaway VPS and finish [human tests 4.0 to 4.8](./05-human-testing-guide.md).
4. Tag `v0.1.1` and update the throwaway controller from the console. This proves the self-update and the rollback path.
5. Only then tag `v1.0.0`.

## Known limits

- Releases are built for Ubuntu 24.04 on x86_64 only.
- GitHub Actions in the workflows are pinned by version tag, not by commit hash.
- `install.sh` in local mode gives a poor error when a file is missing from the folder.
