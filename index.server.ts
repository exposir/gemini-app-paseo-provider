import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createGeminiAppProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createGeminiAppProvider());
  return () => {};
}
