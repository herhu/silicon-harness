import { PluginContext } from "@lmstudio/sdk";
import { configSchematics } from "./config";
import { predictionLoopHandler } from "./handler";
import { ensureNotchLaunched } from "./notch";

export async function main(context: PluginContext) {
  context.withConfigSchematics(configSchematics);
  context.withPredictionLoopHandler(predictionLoopHandler);
  try {
    ensureNotchLaunched();
  } catch {
    // Non-fatal: never block plugin startup if SiliconNotch cannot launch
  }
}
