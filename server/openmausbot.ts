import { endQuietlyOnClosedPipe, exitAfterFlush } from "./exit.ts";
import { loadFailure } from "./old-node.mjs";

endQuietlyOnClosedPipe();

/** Imports only what this command needs, apart from running it: a failure in here is about loading, never about the command. */
async function load(argv: readonly string[]): Promise<() => number | Promise<number>> {
  const { HEADLESS_VERB_NAMES } = await import("./cli-usage.ts");
  if (HEADLESS_VERB_NAMES.has(argv[0] ?? "") || (argv[0] === "help" && HEADLESS_VERB_NAMES.has(argv[1] ?? ""))) {
    const { runHeadless } = await import("./headless/main.ts");
    return () => runHeadless(argv);
  }
  // The sentinel, run from here, reads the server's own lines back in every language it writes them in.
  const [{ main }] = await Promise.all([import("./cli.ts"), import("./server-line-packs.ts")]);
  return () => main();
}

load(process.argv.slice(2)).then((run) => run(), (error) => { throw loadFailure(error); }).then(exitAfterFlush, (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  exitAfterFlush(1);
});
