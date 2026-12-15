import { buildServer } from "./server.js";
import { config } from "./config.js";
import { startPrintSweeper } from "./printing.js";

buildServer()
  .listen({ port: config.port, host: "0.0.0.0" })
  .then(() => { console.log(`API listening on :${config.port}`); startPrintSweeper(); });
