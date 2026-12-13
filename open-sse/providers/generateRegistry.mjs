import { readdir, readFile, writeFile } from "node:fs/promises";

const registry = new URL("./registry/", import.meta.url);
const index = new URL("index.js", registry);
const hidden = new Set(["trae.js", "windsurf.js", "devin-cli.js"]);
const source = await readFile(index, "utf8");
const ordered = [...source.matchAll(/^import \w+ from "\.\/([^"/]+\.js)";/gm)].map((match) => match[1]);
const files = (await readdir(registry)).filter((file) => file.endsWith(".js") && file !== "index.js" && file !== "REGISTRY_TEMPLATE.js");
const entries = [...new Set([...ordered, ...files.sort()])].filter((file) => !hidden.has(file));
const imports = entries.map((file, i) => `import p${i} from "./${file}";`);
const values = entries.map((_, i) => `  p${i},`);
await writeFile(index, [
  "// Auto-generated: static imports for all registry entries",
  "// Regenerate with: node open-sse/providers/generateRegistry.mjs",
  "// trae and windsurf lack tool calling; devin-cli executes a local agent. Keep them hidden.",
  ...imports,
  "export default [",
  ...values,
  "];",
  "",
].join("\n"));
