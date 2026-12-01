import { runWorker } from "@paperclipai/plugin-sdk";
import { readKyoubeConfig } from "@kyoube/plugin-kit/worker";
import { createTerminalPlugin } from "./plugin.js";
import { createNodePtySpawner } from "./pty.js";

const plugin = createTerminalPlugin({
  createSpawner: createNodePtySpawner,
  loadKyoubeConfig: () => readKyoubeConfig(["home", "hermesHome"]),
});

export default plugin;
runWorker(plugin, import.meta.url);
