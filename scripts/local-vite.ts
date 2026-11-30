import { randomUUID } from "node:crypto";
import type { RequestListener } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { createServer } from "vite";

function hasCreateServer(
  vite: unknown
): vite is { createServer: typeof createServer } {
  return (
    typeof vite === "object" &&
    vite !== null &&
    "createServer" in vite &&
    typeof vite.createServer === "function"
  );
}

const { resolve } = createRequire(path.join(process.cwd(), "package.json"));
const vite: unknown = await import(pathToFileURL(resolve("vite")).href);

if (!hasCreateServer(vite)) {
  throw new Error("Vite does not export createServer.");
}

const url = new URL(process.argv[2] ?? "");

const server = await vite.createServer({
  server: { open: false, port: Number(url.port), strictPort: true },
});

const { httpServer } = server;

if (!httpServer) {
  throw new Error("Vite did not create an HTTP server.");
}

await server.listen();

// Two servers can bind the same port on IPv4 and IPv6 loopback.
const readinessHeader = "x-local-vite-readiness";
const token = randomUUID();

const markProbe: RequestListener = (request, response) => {
  if (request.headers[readinessHeader] === token) {
    response.setHeader(readinessHeader, token);
  }
};

httpServer.prependListener("request", markProbe);

try {
  const response = await fetch(url, {
    headers: { [readinessHeader]: token },
    redirect: "manual",
  });

  await response.body?.cancel();

  if (response.headers.get(readinessHeader) !== token) {
    throw new Error(`${url.origin} answered from a different server.`);
  }

  if (response.status >= 500) {
    throw new Error(`The app answered with HTTP ${response.status}.`);
  }
} finally {
  httpServer.off("request", markProbe);
}

server.printUrls();

process.send?.("ready");
