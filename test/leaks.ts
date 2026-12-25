/** Finds `any` and `unknown` in what the mapper gives, in its text and in the types a checker sees. */

/** The leaks in the text of a virtual module. A key or a text that holds the word is none. */
export const leaksIn = (module: string): ReadonlyArray<string> =>
  module
    .replaceAll(/"(?:[^"\\]|\\.)*"/gu, '""')
    .match(/(?<![\w$.])(?:any|unknown)(?![\w$]|\??:)/gu) ?? [];

type Depth = readonly [0, 0, 0, 0, 0, 0];

type Less<Left extends ReadonlyArray<0>> = Left extends readonly [
  0,
  ...infer Rest extends ReadonlyArray<0>,
]
  ? Rest
  : [];

type Leaf = string | number | bigint | boolean | null | undefined | void;

/** `"any"` or `"unknown"` when one stands anywhere in `Type`, six levels deep; `never` when none does. */
export type Leaks<Type, Left extends ReadonlyArray<0> = Depth> = 0 extends 1 & Type
  ? "any"
  : unknown extends Type
    ? "unknown"
    : Left extends readonly []
      ? never
      : Type extends Leaf
        ? never
        : Type extends ReadonlyArray<infer Item>
          ? Leaks<Item, Less<Left>>
          : { [Key in keyof Type]-?: Leaks<Type[Key], Less<Left>> }[keyof Type];

/** Compiles only when both types are the same. */
export const sameType = <Left, Right>(
  ..._proof: (<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2
    ? []
    : ["not the same type"]
): void => {};
