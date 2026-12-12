// Biome and tsc own lint and types. Check local UI conventions on Vite's TSX syntax tree.
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { parseSync } from "vite";

const root = "web/src/";
const files = new Set(
  readdirSync(root, { recursive: true })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /\.(tsx?|css)$/.test(file))
    .sort(),
);
const graph = new Map();
const stockColor =
  /^(?:black|white|dark|gray|grey|red|pink|grape|violet|indigo|blue|cyan|teal|green|lime|yellow|orange)(?:\.\d+)?$/i;

function checkPalette(file, source, report) {
  if (file === "design-system/tokens/colors.ts") return;
  const literal = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)\(/i.exec(
    source,
  );
  if (literal) report("Define palette values in design-system/tokens/colors.ts", literal.index);
  if (file === "design-system/theme.ts") return;
  const raw =
    /--mantine-(?:primary-color|color-(?!scheme\b))|\btw:[\w:-]*(?:bg|text|border|ring|fill|stroke|outline)-(?:black|white|[a-z]+-\d{2,3})\b/.exec(
      source,
    );
  if (raw) report("Use a semantic color instead of a library shade", raw.index);
  const mix = source.indexOf("color-mix(");
  if (mix >= 0 && file !== "design-system/theme.module.css") report("Define tints in the theme", mix);
  if (!file.endsWith(".css")) return;
  for (const match of source.matchAll(
    /(?:^|\s)(?:color|background(?:-color)?|fill|stroke|border-color):\s*([a-z]+)\s*;/gim,
  )) {
    if (stockColor.test(match[1])) report("Use a --wb color token", match.index);
  }
}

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
  const report = (message, offset = 0, severity = "error") => {
    const line = source.slice(0, offset).split("\n").length;
    if (severity === "warning") {
      console.warn(`${root + file}:${line}: warning: ${message}`);
      return;
    }
    console.error(`${root + file}:${line}: ${message}`);
    process.exitCode = 1;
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
    if (resolved) imports.push(resolved);
  }

  checkPalette(file, source, report);
  const suppression = /(?:biome-ignore|@ts-(?:ignore|expect-error|nocheck))\b/.exec(source);
  if (suppression) report("Remove suppression", suppression.index);
  if (file.endsWith(".css")) {
    const selector = /\.(?:mantine-[\w-]+|m_[a-f0-9]+)\b/i.exec(source);
    if (selector) report("Use the Mantine styles API", selector.index);
    for (const match of source.matchAll(/@import\s+(?:url\()?["']([^"']+)["']/g)) dependency(match[1], match.index);
  } else checkModule(file, source, dependency, report);
  graph.set(file, imports);
}

function checkModule(file, source, dependency, report) {
  const { program, errors } = parseSync(file, source);
  for (const error of errors) report(error.message);
  const view = file.endsWith(".tsx");
  const components = [];
  for (const node of walk(program)) {
    const type = node.type;
    if (type === "ImportDeclaration" || type.startsWith("Export") || type === "ImportExpression") {
      if (typeof node.source?.value === "string") dependency(node.source.value, node.start);
      else if (type === "ImportExpression") report("Use a literal import path", node.start);
    }
    const key =
      type === "JSXAttribute" ? node.name.name : type === "Property" ? (node.key.name ?? node.key.value) : undefined;
    const colorMap = type === "VariableDeclarator" && /(?:Color|_COLOR)$/.test(node.id.name);
    if (colorMap || /^(?:color|c|bg|fill|stroke|background|backgroundColor|borderColor|iconColor)$/.test(key)) {
      for (const part of walk(colorMap ? node.init : node.value)) {
        if (part.type === "Literal" && stockColor.test(part.value)) report("Use a semantic color", part.start);
      }
    }
    if (type === "JSXOpeningElement" && ["Button", "ActionIcon"].includes(node.name.name)) {
      for (const attr of node.attributes) {
        if (/^(size|radius|h|mih|mah|fz|p|p[xytrblse])$/.test(attr.name?.name)) {
          report(`Use shared button sizing instead of ${attr.name.name}`, attr.start, "warning");
        }
      }
    }
    if (
      type === "JSXOpeningElement" &&
      node.name.name === "Select" &&
      file !== "design-system/primitives/SearchSelect.tsx" &&
      node.attributes.some((attr) => attr.name?.name === "searchable")
    ) {
      report("Use SearchSelect for searchable fields", node.start);
    }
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
    if (type === "CallExpression" || type === "NewExpression") {
      const name = node.callee.name ?? node.callee.property?.name;
      if (node.callee.object?.name === "window" && name === "confirm")
        report("Use ConfirmDialog for confirmations", node.start);
      if (!view) continue;
      if (["fetch", "XMLHttpRequest", "WebSocket", "EventSource"].includes(name))
        report("No network calls in views", node.start);
      if (
        ["useState", "useReducer", "useEffect", "useLayoutEffect", "useQuery", "useMutation", "useForm"].includes(name)
      )
        report("Move state, effects and data access to hooks/", node.start);
    }
  }
  const expected = file === "playground/main.tsx" || file === "main.tsx" ? "" : posix.basename(file, ".tsx");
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
