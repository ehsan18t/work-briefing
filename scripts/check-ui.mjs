// Biome and tsc own lint and types. Check local UI conventions on Vite's TSX syntax tree.
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { parseSync } from "vite";

const inventory = process.argv.includes("--inventory");
const root = "web/src/";
const files = new Set(
  readdirSync(root, { recursive: true })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /\.(tsx?|css)$/.test(file))
    .sort(),
);
const graph = new Map();

function layer(file) {
  if (file.startsWith("playground/")) return 4;
  if (!file.startsWith("design-system/")) return 0;
  if (/^design-system\/(composites\/|index\.ts$)/.test(file)) return 3;
  if (file.startsWith("design-system/primitives/")) return 2;
  return 1;
}

function* walk(node) {
  if (!node?.type) return;
  yield node;
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) yield* walk(item);
    } else yield* walk(child);
  }
}

function check(file) {
  const source = readFileSync(root + file, "utf8");
  const level = layer(file);
  const imports = [];
  const report = (message, offset = 0) => {
    const line = source.slice(0, offset).split("\n").length;
    console.error(`${root + file}:${line}: ${message}`);
    if (level || !inventory) process.exitCode = 1;
  };
  function dependency(path, offset) {
    if (!path.startsWith(".") && !path.startsWith("/")) return;
    const target = path.startsWith("/") ? path.replace(/^\/src\//, "") : posix.join(posix.dirname(file), path);
    const resolved = [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`, `${target}/index.tsx`].find(
      (name) => files.has(name),
    );
    const to = layer(resolved ?? target);
    if (level ? !to || to > level : to === 4) report(`Invalid layer import: ${path}`, offset);
    if (level && !resolved) report(`Unresolved local import: ${path}`, offset);
    if (level && resolved) imports.push(resolved);
  }

  const scoped = level || inventory;
  if (scoped) {
    const suppression = /(?:biome-ignore|@ts-(?:ignore|expect-error|nocheck))\b/.exec(source);
    if (suppression) report("Remove suppression", suppression.index);
    const color = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|hwb|oklch|oklab)\(/i.exec(source);
    if (color && !file.startsWith("design-system/tokens/")) report("Use a color token", color.index);
  }
  if (file.endsWith(".css")) {
    const selector = /\.(?:mantine-[\w-]+|m_[a-f0-9]+)\b/i.exec(source);
    if (scoped && selector) report("Use the Mantine styles API", selector.index);
    for (const match of source.matchAll(/@import\s+(?:url\()?["']([^"']+)["']/g)) dependency(match[1], match.index);
  } else checkModule(file, source, scoped, dependency, report);
  if (level) graph.set(file, imports);
}

function checkModule(file, source, scoped, dependency, report) {
  const { program, errors } = parseSync(file, source);
  for (const error of errors) report(error.message);
  const view = scoped && file.endsWith(".tsx");
  const components = [];
  for (const node of walk(program)) {
    const type = node.type;
    if (type === "ImportDeclaration" || type.startsWith("Export") || type === "ImportExpression") {
      if (typeof node.source?.value === "string") dependency(node.source.value, node.start);
      else if (type === "ImportExpression" && scoped) report("Use a literal import path", node.start);
    }
    if (!scoped) continue;
    if (type === "FunctionDeclaration" || type === "ClassDeclaration" || type === "VariableDeclarator") {
      const name = node.id?.name;
      if (/^use[A-Z]/.test(name) && !file.includes("/hooks/")) report("Move hook to hooks/", node.start);
      if (
        view &&
        /^[A-Z]/.test(name) &&
        (type !== "VariableDeclarator" || /Function|CallExpression/.test(node.init?.type))
      ) {
        components.push(name);
      }
    }
    if ((type === "TSTypeAliasDeclaration" || type === "TSInterfaceDeclaration") && !file.includes("/types/")) {
      report("Move type to types/", node.start);
    }
    if (type === "TSTypeAssertion" || (type === "TSAsExpression" && node.typeAnnotation.typeName?.name !== "const")) {
      report("Narrow the value instead of asserting a type", node.start);
    }
    if (view && (type === "CallExpression" || type === "NewExpression")) {
      const name = node.callee.name ?? node.callee.property?.name;
      if (["fetch", "XMLHttpRequest", "WebSocket", "EventSource"].includes(name))
        report("No network calls in views", node.start);
      if (["useState", "useReducer", "useEffect", "useLayoutEffect"].includes(name))
        report("Move state/effects to hooks/", node.start);
    }
  }
  const expected = file === "playground/main.tsx" ? "" : posix.basename(file, ".tsx");
  if (view && components.join(", ") !== expected) {
    report(`Expected ${expected || "bootstrap only"}; found ${components.join(", ") || "no named component"}`);
  }
}

for (const file of files) check(file);

const done = new Set();
function visit(file, path) {
  if (done.has(file)) return;
  if (path.includes(file)) {
    console.error(`UI import cycle: ${[...path, file].join(" -> ")}`);
    process.exitCode = 1;
    return;
  }
  for (const next of graph.get(file) ?? []) visit(next, [...path, file]);
  done.add(file);
}
for (const file of graph.keys()) visit(file, []);
