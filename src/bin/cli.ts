import { runForgeCli } from "../cli/cli";

runForgeCli().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
