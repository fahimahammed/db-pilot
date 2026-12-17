/** A CycloneDX bill of materials, from the pnpm lock file and the helper's go.mod. */
export interface Component {
  type: 'library' | 'platform';
  name: string;
  version: string;
  purl: string;
}

export function sbom(t: { version: string; lock: string; goMod: string; goVersion: string; node: string }) {
  const components: Component[] = [];
  // The lock file has a first document for pnpm itself. The program's packages are in the last one.
  const main = t.lock.split(/^---$/m).at(-1) ?? '';
  const packages = /^packages:\n([\s\S]*?)(?=^\S|$(?![\s\S]))/m.exec(main)?.[1] ?? '';
  for (const [, key = ''] of packages.matchAll(/^ {2}'?([^\s'][^']*?)'?:$/gm)) {
    const at = key.indexOf('@', 1);
    const name = key.slice(0, at);
    const version = key.slice(at + 1).replace(/\(.*$/, '');
    components.push({ type: 'library', name, version, purl: `pkg:npm/${name.replace('@', '%40')}@${version}` });
  }
  for (const [, name = '', version = ''] of t.goMod.matchAll(/^\s+([\w./-]+)\s+(v[\w.+-]+)/gm)) {
    components.push({ type: 'library', name, version, purl: `pkg:golang/${name}@${version}` });
  }
  components.push(
    { type: 'platform', name: 'go', version: t.goVersion, purl: `pkg:generic/go@${t.goVersion}` },
    { type: 'platform', name: 'node', version: t.node, purl: `pkg:generic/node@${t.node}` },
  );
  return {
    bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
    metadata: { component: { type: 'application', name: 'dbpilot', version: t.version } },
    components: components.filter((c, i) => components.findIndex((o) => o.purl === c.purl) === i),
  };
}
