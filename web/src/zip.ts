import { zipSync, type Zippable } from 'fflate';

/**
 * Bundles converted files. Level 0 (store): image formats are already
 * compressed, so deflating again only costs time.
 */
export async function zipFiles(files: { name: string; blob: Blob }[]): Promise<Blob> {
  const entries: Zippable = {};
  const used = new Set<string>();
  for (const f of files) {
    const name = uniqueName(f.name, used);
    entries[name] = [new Uint8Array(await f.blob.arrayBuffer()), { level: 0 }];
  }
  return new Blob([zipSync(entries)], { type: 'application/zip' });
}

export function uniqueName(name: string, used: Set<string>): string {
  let candidate = name;
  const dot = name.lastIndexOf('.');
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 2; used.has(candidate); i++) candidate = `${base} (${i})${ext}`;
  used.add(candidate);
  return candidate;
}
