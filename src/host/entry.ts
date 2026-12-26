import { hostServiceRuntime } from "virtax";
import { createHostHttpServer } from "./server.js";

function parseListen(listen: string): { host: string; port: number } {
  const trimmed = listen.trim();
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    const host = trimmed.slice(1, closeBracket);
    const rest = trimmed.slice(closeBracket + 1);
    const port = rest.startsWith(":") ? Number(rest.slice(1)) : 80;
    return { host, port };
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0 && trimmed.indexOf(":") === lastColon) {
    return {
      host: trimmed.slice(0, lastColon),
      port: Number(trimmed.slice(lastColon + 1)),
    };
  }
  return { host: trimmed, port: 80 };
}

async function main(): Promise<void> {
  const runtime = await hostServiceRuntime();
  const { host, port } = parseListen(runtime.listen);
  const { server } = createHostHttpServer(runtime);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  console.log(`virtax-pulse host service listening on ${host}:${port}`);

  const shutdown = (signal: string): void => {
    console.log(`virtax-pulse host service received ${signal}, closing`);
    server.close(() => {
      runtime.close();
      process.exit(0);
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
