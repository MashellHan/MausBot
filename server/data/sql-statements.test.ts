import { describe, expect, it } from "vitest";
import { queryRelation, singleStatement } from "./sql-statements.ts";
import { DataFailure } from "./types.ts";

describe("server/data/sql-statements", () => {
  it("tokenizes top-level words, quoted identifiers, commas, strings, and collapses parenthesized blocks", () => {
    const sql = 'SELECT "user""name", count(a, b) FROM my_table WHERE note = \'a;b\';  -- trailing';
    const { tokens, end } = singleStatement(sql);
    expect(sql.slice(0, end)).toBe('SELECT "user""name", count(a, b) FROM my_table WHERE note = \'a;b\'');
    expect(tokens).toEqual([
      { kind: "word", raw: "SELECT", text: "SELECT" },
      { kind: "ident", raw: '"user""name"', text: '"user""name"' },
      { kind: "punct", raw: ",", text: "," },
      { kind: "word", raw: "count", text: "COUNT" },
      { kind: "block", raw: "(…)", text: "(…)" },
      { kind: "word", raw: "FROM", text: "FROM" },
      { kind: "word", raw: "my_table", text: "MY_TABLE" },
      { kind: "word", raw: "WHERE", text: "WHERE" },
      { kind: "word", raw: "note", text: "NOTE" },
      { kind: "word", raw: "'…'", text: "'…'" },
    ]);
  });

  it("ignores semicolons inside strings, dollar-quoted strings, line comments, and nested block comments", () => {
    const sql = [
      "/* outer /* inner ; still comment */ end ; */",
      "-- line comment ; ignored",
      "SELECT $$semi;colon$$, $tag$other;semi$tag$, 'escaped '' ; quote'",
      "FROM tbl;",
    ].join("\n");
    const { tokens, end } = singleStatement(sql);
    expect(tokens.map((t) => t.text)).toEqual(["SELECT", "'…'", ",", "'…'", ",", "'…'", "FROM", "TBL"]);
    expect(sql.slice(end)).toBe(";");
  });

  it("rejects multi-statement SQL with invalid_input DataFailure and hint", () => {
    let caught: unknown;
    try {
      singleStatement("SELECT 1; DROP TABLE users");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DataFailure);
    const failure = caught as DataFailure;
    expect(failure.error.code).toBe("invalid_input");
    expect(failure.error.message).toBe("One statement per call.");
    expect(failure.error.hint).toBe("Send each statement in its own data_sql call.");
  });

  it("handles DuckDB E-escape strings, rejects ambiguous digit-prefixed E-strings, and joins line-continued string literals", () => {
    // Valid E'...' escape keeps semicolon inside literal
    const escaped = singleStatement("SELECT E'it\\'s;ok' FROM t");
    expect(escaped.tokens.map((t) => t.text)).toEqual(["SELECT", "E", "'…'", "FROM", "T"]);

    // Identifier ending in E does NOT enable backslash escapes, so 'a\' ends at the quote and ; DROP is a second statement
    expect(() => singleStatement("SELECT colE'a\\'; DROP TABLE x")).toThrow("One statement per call.");

    // Ambiguous digit + E'...' where backslash reading disagrees with plain reading is refused
    expect(() => singleStatement("SELECT 1E'a\\'b'")).toThrow("Put a space before E'…' so the string reads one way.");
    // Unambiguous digit + E'...' (no backslash) succeeds
    expect(singleStatement("SELECT 1E'abc'").tokens.map((t) => t.text)).toEqual(["SELECT", "E", "'…'"]);

    // Line-broken continued string literals stay one literal even with comment lines between them
    const continued = singleStatement("SELECT 'part1' -- comment\n  'part2;still-one'");
    expect(continued.tokens.map((t) => t.text)).toEqual(["SELECT", "'…'"]);
  });

  it("rejects unterminated comments, dollar-quoted strings, quoted identifiers, and string literals", () => {
    expect(() => singleStatement("SELECT /* outer /* inner */")).toThrow("Unterminated comment.");
    expect(() => singleStatement("SELECT $tag$never closed")).toThrow("Unterminated dollar-quoted string.");
    expect(() => singleStatement('SELECT "unclosed_ident')).toThrow("Unterminated quoted identifier.");
    expect(() => singleStatement("SELECT 'unclosed string")).toThrow("Unterminated string literal.");
  });

  it("queryRelation wraps single statement without trailing semicolon and preserves trailing newline safety", () => {
    expect(queryRelation("SELECT 1; -- comment")).toBe("(SELECT 1\n)");
    expect(queryRelation("SELECT 1 -- trailing comment")).toBe("(SELECT 1 -- trailing comment\n)");
    expect(() => queryRelation("SELECT 1; SELECT 2")).toThrow("One statement per call.");
  });
});
