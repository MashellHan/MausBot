import { describe, expect, it } from "vitest";
import { matchesIfNoneMatch } from "./http-etag.ts";

describe("matchesIfNoneMatch", () => {
  it("matches RFC 9110 weak/strong tags, lists with quoted commas, *, and string[] headers", () => {
    expect([
      matchesIfNoneMatch('W/"abc"', '"abc"'), matchesIfNoneMatch('"abc"', 'W/"abc"'),
      matchesIfNoneMatch('"other", W/"abc", "z"', '"abc"'), matchesIfNoneMatch('"a,b", W/"c,d"', '"c,d"'),
      matchesIfNoneMatch("*", 'W/"abc"'), matchesIfNoneMatch(['"x"', 'W/"abc"'], '"abc"'),
      matchesIfNoneMatch(undefined, '"abc"'), matchesIfNoneMatch('w/"abc"', '"abc"'),
      matchesIfNoneMatch("abc", '"abc"'), matchesIfNoneMatch('"abc"', "invalid"),
    ]).toEqual([true, true, true, true, true, true, false, false, false, false]);
  });
});
