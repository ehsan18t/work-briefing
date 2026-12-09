// Pre-commit: exports the index to a temporary folder and runs Biome there.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"], {
  encoding: "utf8",
})
  .split("\0")
  .filter((f) => /\.(ts|tsx|js|mjs|json|jsonc|css)$/.test(f));
if (!staged.length) process.exit(0);

const dir = mkdtempSync(join(tmpdir(), "briefing-staged-"));
try {
  execFileSync("git", ["checkout-index", "--all", `--prefix=${dir}/`]);
  if (existsSync("node_modules"))
    cpSync("node_modules/@biomejs", join(dir, "node_modules/@biomejs"), { recursive: true });
  const biome = join(process.cwd(), "node_modules", ".bin", process.platform === "win32" ? "biome.cmd" : "biome");
  const res = spawnSync(biome, ["check", "--error-on-warnings", "--no-errors-on-unmatched", ...staged], {
    cwd: dir,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  process.exitCode = res.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
