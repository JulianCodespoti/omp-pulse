import { rolldown } from "../../node_modules/rolldown/dist/index.mjs";
import { resolve } from "node:path";

import { root } from "./react-dom.mjs";

// A source module with value imports between extensionless paths, which
// Node's type stripping cannot resolve, loaded as one ESM bundle. No DOM.
export async function importBundled(relativePath) {
  const build = await rolldown({
    input: resolve(root, relativePath), platform: "node",
    resolve: { alias: { "@": resolve(root, "web/src") } },
    logLevel: "silent",
  });
  try {
    const { output } = await build.generate({ format: "esm" });
    return await import(`data:text/javascript;base64,${Buffer.from(output[0].code).toString("base64")}`);
  } finally { await build.close(); }
}
