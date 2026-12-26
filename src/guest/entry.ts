import { serveGuestService } from "virtax";
import { PulseGuestAgent } from "./agent.js";

async function main(): Promise<void> {
  const agent = new PulseGuestAgent();
  const served = await serveGuestService(agent, {
    methods: agent.methods(),
  });
  console.log(`virtax-pulse guest agent listening on ${served.socket}`);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`virtax-pulse guest agent received ${signal}, closing`);
    await served.close();
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
