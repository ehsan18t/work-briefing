// Run both checks against the index, sharing installed dependencies only.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMRD"], {
  encoding: "utf8",
})
  .split("\0")
  .filter((f) => /\.(ts|tsx|js|mjs|json|jsonc|css)$/.test(f));
if (!staged.length) process.exit(0);

const dir = mkdtempSync(join(tmpdir(), "briefing-staged-"));
try {
  execFileSync("git", ["checkout-index", "--all", `--prefix=${dir}/`]);
  symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"), "junction");
  execFileSync(process.execPath, ["scripts/check-ui.mjs"], { cwd: dir, stdio: "inherit" });
  const changed = staged.filter((file) => existsSync(join(dir, file)));
  if (changed.length) {
    const biome = join(process.cwd(), "node_modules", ".bin", process.platform === "win32" ? "biome.cmd" : "biome");
    const res = spawnSync(biome, ["check", "--error-on-warnings", "--no-errors-on-unmatched", ...changed], {
      cwd: dir,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    process.exitCode = res.status ?? 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
