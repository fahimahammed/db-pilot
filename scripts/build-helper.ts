/**
 * Builds the root helper for database servers. Go is kept in .tools/ of this project: it is
 * downloaded once, checked against the checksum below, and never installed on the system.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const VERSION = '1.27.5';
const CHECKSUMS: Record<string, string> = {
  'darwin-amd64': '830cfc7aa9cac957f03908131bee2a0e0e5d5b22f1596e2b5dcdd8740e1ee597',
  'darwin-arm64': 'fc3e42ad253316ca380b8c79650e5949a2070035240bcba14020400eef19d2b0',
  'linux-amd64': '174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91',
  'linux-arm64': '6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb',
};
const root = join(import.meta.dirname, '..');
const tools = join(root, '.tools');
const go = join(tools, 'go', 'bin', 'go');
const env = {
  ...process.env, CGO_ENABLED: '0', GOTOOLCHAIN: 'local', GOPROXY: 'off', GOFLAGS: '',
  GOCACHE: join(tools, 'go-cache'), GOPATH: join(tools, 'go-path'),
};

function installedVersion(): string {
  return existsSync(go) ? execFileSync(go, ['env', 'GOVERSION'], { env, encoding: 'utf8' }).trim() : '';
}

async function installGo(): Promise<void> {
  const platform = `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
  const checksum = CHECKSUMS[platform];
  if (!checksum) throw new Error(`Go ${VERSION} for ${platform} is not on the list in this script`);
  const url = `https://go.dev/dl/go${VERSION}.${platform}.tar.gz`;
  console.log(`Downloading ${url} to .tools/`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered with ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(archive).digest('hex') !== checksum) {
    throw new Error('The download does not have the expected checksum');
  }
  mkdirSync(tools, { recursive: true });
  const temp = mkdtempSync(join(tools, 'download-'));
  try {
    writeFileSync(join(temp, 'go.tgz'), archive);
    execFileSync('tar', ['xzf', 'go.tgz'], { cwd: temp });
    rmSync(join(tools, 'go'), { recursive: true, force: true });
    renameSync(join(temp, 'go'), join(tools, 'go'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (installedVersion() !== `go${VERSION}`) await installGo();
const cwd = join(root, 'helper');
if (process.argv[2] === 'test') {
  execFileSync(go, ['vet', './...'], { cwd, env, stdio: 'inherit' });
  execFileSync(go, ['test', './...'], { cwd, env, stdio: 'inherit' });
} else {
  for (const arch of ['amd64', 'arm64']) {
    const out = join('dist', `dbpilot-helper-linux-${arch}`);
    // The same source always gives the same file, so its checksum says which version a server has.
    execFileSync(go, ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w -buildid=', '-o', out, '.'], {
      cwd, env: { ...env, GOOS: 'linux', GOARCH: arch }, stdio: 'inherit',
    });
    console.log(`Built helper/${out}`);
  }
}
