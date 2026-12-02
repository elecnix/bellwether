// The types of scripts/release-runtime.js, which is plain JavaScript because the
// Node that fails its first check cannot load a TypeScript file (issue #585).
// Its behavior is covered through both of its callers, in
// test/unit/release.test.ts: once through release() and once through the
// scripts/release-check.js entry.

/** A release version, as `npm run release -- 0.1.26` names one. */
export declare const VERSION: RegExp;

/**
 * The version the refusal prints in the command it suggests, or `<version>`
 * when the caller named none.
 */
export declare function targetIn(argv: readonly string[]): string;

/** The directories that hold a Node which strips types and its gh, ahead of PATH. */
export declare function prefixOn(home: string): string;

/** The refusal for a Node that cannot strip TypeScript types, or nothing when it can. */
export declare function typescriptRefusal(facts: {
  node: string;
  /** `process.features.typescript`: a mode name, `false`, or nothing on an older Node. */
  typescript: string | false | undefined;
  home: string;
  target: string;
}): string | undefined;

/** The refusal for a PATH with no gh on it, or nothing when one is there. */
export declare function ghRefusal(facts: {
  /** What `findOnPath('gh')` answered. */
  gh: string | undefined;
  home: string;
  target: string;
}): string | undefined;

/** Where `command` is on `search`, or nothing when no directory there holds it. */
export declare function findOnPath(command: string, search?: string): string | undefined;
