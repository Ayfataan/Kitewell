import { createApp } from "./app.js";
import { resolveNetwork } from "./networkConfig.js";

const PORT = Number(process.env.PORT) || 8787;

/** Bad configuration is fatal: fail fast instead of serving with a guess. */
let network;
let app;
try {
  network = resolveNetwork(process.env);
  app = createApp();
} catch (err) {
  console.error(`Kitewell backend cannot start: ${err.message}`);
  process.exit(1);
}

const server = app.listen(PORT, () => {
  console.log(`Kitewell backend listening on http://localhost:${PORT}`);
  console.log(`Network: ${network.network} · Horizon: ${network.horizonUrl}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    app.locals.closeStreams();
    server.close(() => process.exit(0));
  });
}
