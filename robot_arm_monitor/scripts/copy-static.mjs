import { cp, mkdir } from "node:fs/promises";

await mkdir("dist/renderer", { recursive: true });
await cp("src/renderer/index.html", "dist/renderer/index.html");
await cp("src/renderer/styles.css", "dist/renderer/styles.css");
await cp("src/renderer/sim.html", "dist/renderer/sim.html");
await cp("src/renderer/sim.css", "dist/renderer/sim.css");
