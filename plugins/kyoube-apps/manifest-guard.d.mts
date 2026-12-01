import type { Metafile } from "esbuild";

export declare const WORKER_EXTERNAL: string[];
export declare const MANIFEST_ALLOWED_PACKAGES: string[];
export declare function packageOf(input: string): string | null;
export declare function assertManifestKeepsOutWorkerPackages(metafile: Metafile, external?: readonly string[], allowed?: readonly string[]): void;
