export {};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response("aot-server-ok"),
});

try {
  const response = await fetch(server.url);
  const body = await response.text();
  console.log(
    JSON.stringify({
      ok: true,
      status: response.status,
      body,
      port: server.port,
      argv: process.argv,
      execPath: process.execPath,
      bunVersion: process.versions.bun,
    }),
  );
} finally {
  await server.stop(true);
}
