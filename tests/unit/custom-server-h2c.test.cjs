const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const test = require("node:test");
const zlib = require("node:zlib");

test("serves h2c POST requests as HTTP/1.1", async () => {
  const originalCreateServer = http.createServer;
  delete require.cache[require.resolve("../../custom-server.js")];
  require("../../custom-server.js");

  const server = http.createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.upgrade, undefined);
    assert.equal(req.headers["http2-settings"], undefined);
    assert.equal(req.headers.connection, "close");
    const body = [];
    for await (const chunk of req) body.push(chunk);
    assert.equal(Buffer.concat(body).toString("utf8"), '{"model":"test","stream":true}');
    res.setHeader("Content-Type", "text/event-stream");
    res.end("data: [DONE]\n\n");
  });
  server.on("upgrade", (_req, socket) => socket.destroy());

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;

    const response = await new Promise((resolve, reject) => {
      const chunks = [];
      const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
        const body = '{"model":"test","stream":true}';
        socket.write([
          "POST /v1/chat/completions HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Connection: Upgrade, HTTP2-Settings",
          "Upgrade: h2c",
          "HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA",
          `Content-Length: ${Buffer.byteLength(body)}`,
          "Content-Type: application/json",
          "",
          "",
        ].join("\r\n"));
        setImmediate(() => socket.write(body));
      });
      socket.setTimeout(2_000, () => {
        socket.destroy();
        reject(new Error("h2c fallback response timed out"));
      });
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      socket.on("error", reject);
    });

    assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
    assert.match(response, /\r\nContent-Type: text\/event-stream\r\n/i);
    assert.match(response, /\r\nConnection: close\r\n/i);
    assert.match(response, /\r\n\r\ndata: \[DONE\]\n\n$/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    http.createServer = originalCreateServer;
  }
});

test("preserves chunked h2c request bodies", async () => {
  const originalCreateServer = http.createServer;
  delete require.cache[require.resolve("../../custom-server.js")];
  require("../../custom-server.js");

  const server = http.createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    assert.equal(Buffer.concat(body).toString("utf8"), '{"model":"chunked"}');
    res.end("ok");
  });
  server.on("upgrade", (_req, socket) => socket.destroy());

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;

    const response = await new Promise((resolve, reject) => {
      const chunks = [];
      const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
        socket.write([
          "POST /v1/chat/completions HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Connection: Upgrade, HTTP2-Settings",
          "Upgrade: h2c",
          "HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA",
          "Transfer-Encoding: chunked",
          "Content-Type: application/json",
          "",
          "",
        ].join("\r\n"));
        const body = '{"model":"chunked"}';
        setImmediate(() => socket.write(`${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`));
      });
      socket.setTimeout(2_000, () => {
        socket.destroy();
        reject(new Error("chunked h2c fallback response timed out"));
      });
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      socket.on("error", reject);
    });

    assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
    assert.match(response, /\r\n\r\nok$/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    http.createServer = originalCreateServer;
  }
});

test("gzips >64KB streamed responses with drain backpressure and bypasses excluded routes/cases", async () => {
  const originalCreateServer = http.createServer;
  delete require.cache[require.resolve("../../custom-server.js")];
  require("../../custom-server.js");

  const largeChunk = Buffer.alloc(32 * 1024, "a");
  const expectedLarge = Buffer.concat([largeChunk, largeChunk, largeChunk]);
  let sawBackpressure = false;
  let sawDrain = false;

  const server = http.createServer((req, res) => {
    if (req.url === "/dashboard/large") {
      res.writeHead(200, [
        "Content-Type", "text/html; charset=utf-8",
        "Content-Length", "999999",
        "Set-Cookie", "a=1",
        "Set-Cookie", "b=2",
      ]);
      const chunks = [largeChunk, largeChunk, largeChunk];
      const pump = () => {
        while (chunks.length) {
          if (!res.write(chunks.shift())) {
            sawBackpressure = true;
            res.once("drain", () => {
              sawDrain = true;
              pump();
            });
            return;
          }
        }
        res.end();
      };
      pump();
      return;
    }
    if (req.url === "/empty") {
      res.writeHead(204, { "Content-Type": "text/html" });
      res.end();
      return;
    }
    if (req.url === "/not-modified") {
      res.writeHead(304, { "Content-Type": "text/html" });
      res.end();
      return;
    }
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("data: hi\n\n");
      return;
    }
    if (req.url.startsWith("/api/v1/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(req.method === "HEAD" ? undefined : "plain");
  });

  const request = (port, path, { method = "GET", acceptEncoding = "gzip" } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: { "Accept-Encoding": acceptEncoding },
      }, (res) => {
        const body = [];
        res.on("data", (c) => body.push(c));
        res.on("end", () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(body),
        }));
      });
      req.setTimeout(2_000, () => {
        req.destroy(new Error(`request timed out: ${method} ${path}`));
      });
      req.on("error", reject);
      req.end();
    });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;

    const large = await request(port, "/dashboard/large");
    assert.equal(large.status, 200);
    assert.equal(large.headers["content-encoding"], "gzip");
    assert.equal(large.headers["content-length"], undefined);
    assert.match(String(large.headers.vary), /accept-encoding/i);
    assert.deepEqual(large.headers["set-cookie"], ["a=1", "b=2"]);
    assert.deepEqual(zlib.gunzipSync(large.body), expectedLarge);
    assert.equal(sawBackpressure, true);
    assert.equal(sawDrain, true);

    for (const [path, opts, expectedBody] of [
      ["/api/v1/chat/completions", {}, '{"ok":true}'],
      ["/dashboard/stream", {}, "plain"],
      ["/events", {}, "data: hi\n\n"],
      ["/dashboard", { acceptEncoding: "gzip;q=0" }, "plain"],
      ["/dashboard", { method: "HEAD" }, ""],
      ["/empty", {}, ""],
      ["/not-modified", {}, ""],
    ]) {
      const r = await request(port, path, opts);
      assert.equal(r.headers["content-encoding"], undefined, `${opts.method || "GET"} ${path}`);
      assert.equal(r.body.toString("utf8"), expectedBody, `${opts.method || "GET"} ${path}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    http.createServer = originalCreateServer;
  }
});
