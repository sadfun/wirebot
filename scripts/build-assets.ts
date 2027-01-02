/**
 * Builds the Mini App browser assets into dist/miniapp/public: copies
 * index.html, and bundles client.tsx and its styles.
 */
import { copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const sourceDirectory = `${projectRoot}src/miniapp`;
const outputDirectory = `${projectRoot}dist/miniapp/public`;

await mkdir(outputDirectory, { recursive: true });
for (const name of ["index.html", "favicon.ico"]) {
  await copyFile(`${sourceDirectory}/${name}`, `${outputDirectory}/${name}`);
}

const result = await Bun.build({
  entrypoints: [`${sourceDirectory}/client.tsx`, `${sourceDirectory}/styles.css`],
  outdir: outputDirectory,
  naming: "app.[ext]",
  target: "browser",
  format: "esm",
  minify: true,
  sourcemap: "none",
  // React ships development and production builds; pick the production one.
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});

if (!result.success) {
  for (const log of result.logs) console.error(log.message);
  process.exit(1);
}
