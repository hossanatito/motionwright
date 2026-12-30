export type Licences = Record<string, { note: string; only?: string[] }>;
export interface Component {
  group: string;
  name: string;
  version: string;
  license: string;
  texts: string[];
  source?: string;
  from?: string;
}
export interface Found {
  components: Component[];
  problems: string[];
}
type Borrowed = { for: string; version: string; file: string; from: string }[];
type Given = { allowed: Licences; borrowed: Borrowed; texts?: string };

export function isAllowed(expression: string, name: string, allowed: Licences): boolean;
export function crateComponents(
  given: Given & {
    crates: { name: string; version: string; license: string; folder: string }[];
  },
): Promise<Found>;
export function bundleComponents(
  given: Given & {
    repo: string;
    modules: string[];
    virtual?: Record<string, string>;
    group?: string;
  },
): Promise<Found>;
export function engineComponents(
  given: Given & {
    list: {
      name: string;
      version: string;
      license: string;
      text: string;
      composed?: boolean;
    }[];
  },
): Promise<Found>;
export function stdComponents(given: {
  sysroot: string;
  version: string;
  allowed: Licences;
}): Promise<Found>;
export function fontComponents(given: {
  publicFolder: string;
  css: string;
  engineFonts: { name: string; version: string; license: string; text: string }[];
  runtimeFonts: string;
  allowed: Licences;
}): Promise<Found>;
export function sortCrates(
  tree: string,
  packages: { name: string; version: string; source: string | null; manifest_path: string }[],
  repo: string,
): { crates: object[]; problems: string[] };
export function unknownFiles(desktop: string, runtime: string): Promise<string[]>;
export function writeNotices(
  given: Found & {
    file: string;
  },
): Promise<void>;
export function writeInstallerNotices(): Promise<void>;
