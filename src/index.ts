import { loadConfig } from "./config.js";
import { buildServer } from "./server.js";

const config = loadConfig();
const server = await buildServer(config);

const close = async (signal: string): Promise<void> => {
  server.log.info({ signal }, "shutting down");
  await server.close();
  process.exit(0);
};

process.once("SIGINT", () => void close("SIGINT"));
process.once("SIGTERM", () => void close("SIGTERM"));

try {
  await server.listen({ host: config.host, port: config.port });
  server.log.info(`OpenDebrid is ready at http://${config.host}:${config.port}`);
} catch (error) {
  server.log.error(error);
  process.exit(1);
}
