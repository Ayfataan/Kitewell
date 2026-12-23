import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "./app.js";
import { decodeStreamId, encodeStreamId } from "./streamGateway.js";

const ACCOUNT = StellarSdk.Keypair.random().publicKey();
const OTHER = StellarSdk.Keypair.random().publicKey();
const env = { NETWORK: "TESTNET", HORIZON_URL: "https://horizon.test.invalid" };

test.beforeEach((t) => t.mock.method(console, "log", () => {}));

function record(token, type = "payment") {
  return { id: token, paging_token: token, type, from: OTHER, to: ACCOUNT,
    amount: "1.0000000", asset_type: "native", transaction_hash: "a".repeat(64),
    created_at: "2026-12-21T00:00:00Z", transaction: { fee_charged: "100", memo_type: "text", memo: "hi" } };
}

function horizon() {
  const subscriptions = [];
  const history = { payments: [], effects: [] };
  let loads = 0;
  let pageGate = null;
  const server = {
    async loadAccount() {
      loads++;
      return { id: ACCOUNT, sequenceNumber: () => "1", balances: [], thresholds: {} };
    },
  };
  for (const type of ["payments", "effects"]) {
    server[type] = () => {
      const builder = {
        forAccount() { return builder; }, cursor(value) { builder.point = value; return builder; },
        order() { return builder; }, limit(value) { builder.size = value; return builder; },
        join() { return builder; },
        async call() {
          const records = history[type].filter((item) => BigInt(item.paging_token) > BigInt(builder.point)).slice(0, builder.size);
          if (pageGate) await pageGate();
          return { records };
        },
        stream(callbacks) {
          const sub = { type, cursor: builder.point, callbacks, closed: false };
          subscriptions.push(sub);
          return () => { sub.closed = true; };
        },
      };
      return builder;
    };
  }
  return { server, subscriptions, history, get loads() { return loads; },
    setPageGate(gate) { pageGate = gate; },
    emit(type, item) {
      history[type].push(item);
      for (const sub of subscriptions) if (sub.type === type && !sub.closed) sub.callbacks.onmessage(item);
    } };
}

async function boot(t, limits) {
  const upstream = horizon();
  const app = createApp({ horizon: upstream.server, env, streamLimits: limits });
  const server = await new Promise((resolve) => { const listener = app.listen(0, () => resolve(listener)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { app.locals.closeStreams(); await new Promise((resolve) => server.close(resolve)); });
  return { upstream, app, base };
}

async function connect(base, path = `/api/stream/account/${ACCOUNT}?types=payments`, headers = {}) {
  const abort = new AbortController();
  const response = await fetch(base + path, { headers, signal: abort.signal });
  if (!response.ok) return { response, close: () => abort.abort() };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  const frames = [];
  return { response, close: () => abort.abort(),
    async next() {
      while (!frames.length) {
        const { value, done } = await Promise.race([
          reader.read(), new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for SSE")), 2000)),
        ]);
        if (done) throw new Error("SSE closed");
        pending += decoder.decode(value, { stream: true });
        while (pending.includes("\n\n")) {
          const end = pending.indexOf("\n\n");
          const raw = pending.slice(0, end);
          pending = pending.slice(end + 2);
          if (raw.startsWith(":")) continue;
          const fields = Object.fromEntries(raw.split("\n").map((line) => {
            const index = line.indexOf(":");
            return [line.slice(0, index), line.slice(index + 2)];
          }));
          frames.push({ event: fields.event, id: fields.id, data: JSON.parse(fields.data) });
        }
      }
      return frames.shift();
    },
  };
}

test("shares upstream, fans out mapped records, and closes after linger", async (t) => {
  const { upstream, base } = await boot(t, { lingerMs: 10 });
  const first = await connect(base);
  const second = await connect(base);
  assert.equal((await first.next()).event, "ready");
  assert.equal((await second.next()).event, "ready");
  assert.equal(upstream.subscriptions.length, 1);
  upstream.emit("payments", record("10"));
  const a = await first.next();
  const b = await second.next();
  assert.equal(a.event, "payment");
  assert.equal(a.data.fee_charged, "100");
  assert.equal(a.data.memo, "hi");
  assert.equal(a.id, b.id);
  assert.deepEqual(decodeStreamId(a.id), { payments: "10" });
  first.close(); second.close();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(upstream.subscriptions[0].closed, true);
});

test("resumes from buffer and Horizon after rollover, without duplicate live events", async (t) => {
  const { upstream, base } = await boot(t, { replay: 2 });
  const first = await connect(base);
  await first.next();
  upstream.emit("payments", record("1"));
  const id = (await first.next()).id;
  upstream.emit("payments", record("2"));
  await first.next();
  const resumed = await connect(base, `/api/stream/account/${ACCOUNT}?types=payments`, { "Last-Event-ID": id });
  await resumed.next();
  assert.equal((await resumed.next()).data.id, "2");
  upstream.emit("payments", record("3"));
  assert.equal((await resumed.next()).data.id, "3");
  first.close(); resumed.close();
  const older = await connect(base, `/api/stream/account/${ACCOUNT}?types=payments`, { "Last-Event-ID": encodeStreamId({ payments: "1" }) });
  await older.next();
  assert.equal((await older.next()).data.id, "2");
  assert.equal((await older.next()).data.id, "3");
  older.close();
});

test("enforces peer and upstream limits and shuts down connections", async (t) => {
  const { app, base } = await boot(t, { perClient: 1, upstreams: 1 });
  const first = await connect(base);
  await first.next();
  const second = await connect(base, `/api/stream/account/${ACCOUNT}?types=payments`, { "X-Forwarded-For": "192.0.2.1" });
  assert.equal(second.response.status, 429);
  first.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const effects = await connect(base, `/api/stream/account/${ACCOUNT}?types=effects`);
  assert.equal(effects.response.status, 503);
  app.locals.closeStreams();
});

test("keeps separate payment and effect cursors in each event ID", async (t) => {
  const { upstream, base } = await boot(t);
  const client = await connect(base, `/api/stream/account/${ACCOUNT}`);
  await client.next();
  upstream.emit("payments", record("10"));
  assert.deepEqual(decodeStreamId((await client.next()).id), { payments: "10" });
  upstream.emit("effects", { id: "20", paging_token: "20", type: "account_credited" });
  const effect = await client.next();
  assert.equal(effect.event, "effect");
  assert.deepEqual(decodeStreamId(effect.id), { payments: "10", effects: "20" });
  client.close();
});

test("queues a live record while an older cursor is replayed from Horizon", async (t) => {
  const { upstream, base } = await boot(t, { replay: 2 });
  const first = await connect(base);
  await first.next();
  for (const token of ["1", "2", "3"]) upstream.emit("payments", record(token));
  for (let i = 0; i < 3; i++) await first.next();
  let release;
  upstream.setPageGate(() => new Promise((resolve) => { release = resolve; }));
  const resumed = await connect(base, `/api/stream/account/${ACCOUNT}?types=payments`, { "Last-Event-ID": encodeStreamId({ payments: "1" }) });
  await resumed.next();
  await new Promise((resolve) => setTimeout(resolve, 0));
  upstream.emit("payments", record("4"));
  release();
  assert.deepEqual([(await resumed.next()).data.id, (await resumed.next()).data.id, (await resumed.next()).data.id], ["2", "3", "4"]);
  first.close(); resumed.close();
});

test("sends a final slow-consumer event when the output cap is exceeded", async (t) => {
  const { upstream, base } = await boot(t, { sendBytes: 160 });
  const client = await connect(base);
  await client.next();
  upstream.emit("payments", record("1"));
  assert.equal((await client.next()).event, "slow-consumer");
  client.close();
});

test("shutdown tells active clients and closes their upstream", async (t) => {
  const { upstream, app, base } = await boot(t);
  const client = await connect(base);
  await client.next();
  app.locals.closeStreams();
  assert.equal((await client.next()).event, "shutdown");
  assert.equal(upstream.subscriptions[0].closed, true);
  client.close();
});

test("reconnects an upstream from its last token and announces the retry", async (t) => {
  const { upstream, base } = await boot(t);
  const client = await connect(base);
  await client.next();
  upstream.emit("payments", record("1"));
  await client.next();
  upstream.subscriptions[0].callbacks.onerror(new Error("disconnected"));
  assert.equal((await client.next()).event, "reconnecting");
  await new Promise((resolve) => setTimeout(resolve, 550));
  assert.equal(upstream.subscriptions[1].cursor, "1");
  upstream.subscriptions[1].callbacks.onmessage(record("1"));
  upstream.emit("payments", record("2"));
  assert.equal((await client.next()).data.id, "2");
  client.close();
});

test("stream delivery invalidates cached account responses", async (t) => {
  const { upstream, base } = await boot(t);
  const route = `/api/account/${ACCOUNT}`;
  await fetch(base + route);
  await fetch(base + route);
  assert.equal(upstream.loads, 1);
  const client = await connect(base);
  await client.next();
  upstream.emit("payments", record("1"));
  await client.next();
  await fetch(base + route);
  assert.equal(upstream.loads, 2);
  client.close();
});
