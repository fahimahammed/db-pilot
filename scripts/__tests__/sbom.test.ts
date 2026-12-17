import { expect, test } from 'vitest';
import { sbom } from '../sbom.ts';

const LOCK = `---
lockfileVersion: '9.0'

packages:

  '@pnpm/exe.linux-x64@12.18.0':
    resolution: {integrity: sha512-x}

---
lockfileVersion: '9.0'

importers:

  .:
    devDependencies: {}

packages:

  '@fastify/cookie@11.0.2':
    resolution: {integrity: sha512-a}

  better-sqlite3@12.4.1:
    resolution: {integrity: sha512-b}

  react-dom@19.2.0(react@19.2.0):
    resolution: {integrity: sha512-c}

snapshots:

  better-sqlite3@12.4.1:
    dependencies: {}
`;
const GO_MOD = 'module dbpilot/helper\n\ngo 1.27\n\nrequire (\n\tgolang.org/x/sys v0.40.0\n)\n';

test('the bill of materials lists every package of the program and of the helper, once', () => {
  const bom = sbom({ version: '1.2.0', lock: LOCK, goMod: GO_MOD, goVersion: '1.27.5', node: '26.6.0' });
  expect(bom).toMatchObject({ bomFormat: 'CycloneDX', specVersion: '1.6', metadata: { component: { name: 'dbpilot', version: '1.2.0' } } });
  expect(bom.components.map((c) => c.purl)).toEqual([
    'pkg:npm/%40fastify/cookie@11.0.2',
    'pkg:npm/better-sqlite3@12.4.1',
    'pkg:npm/react-dom@19.2.0',
    'pkg:golang/golang.org/x/sys@v0.40.0',
    'pkg:generic/go@1.27.5',
    'pkg:generic/node@26.6.0',
  ]);
});
