// Runs the real web_search tool from index.ts once, outside pi.
// Usage: node --experimental-strip-types web-search/test-final.mjs "your query"
// Prints the results; exits 2 printing BLOCKED if Google asks for its human check.
import ext from "./index.ts";

let tool;
await ext({ registerTool: (t) => (tool = t), registerCommand() {}, on() {} });
const ctx = { ui: { notify: (m) => console.error(`[notify] ${m}`) } };
const r = await tool.execute("test", { query: process.argv[2] || "llama.cpp github" }, undefined, undefined, ctx);
const text = r.content[0].text;
if (r.isError && text.includes("blocked")) {
  console.log(`BLOCKED: ${text}`);
  process.exit(2);
}
console.log(`count: ${r.details?.count ?? 0}\n\n${text}`);
process.exit(r.isError ? 1 : 0);
