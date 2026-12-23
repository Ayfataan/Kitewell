import * as StellarSdk from "@stellar/stellar-sdk";
import { mapTransactionFee } from "./transactionFee.js";

export const STREAM_LIMITS = Object.freeze({ perClient: 4, connections: 100, upstreams: 100, sendBytes: 64 * 1024, replay: 128, lingerMs: 5000, heartbeatMs: 15000 });
const TYPES = ["payments", "effects"];

export function encodeStreamId(cursors) {
  return Buffer.from(JSON.stringify(cursors)).toString("base64url");
}

export function decodeStreamId(value) {
  if (!value) return {};
  const parsed = JSON.parse(Buffer.from(value, "base64url").toString());
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      Object.entries(parsed).some(([type, token]) => !TYPES.includes(type) || typeof token !== "string" || !/^\d+(?:-\d+)?$/.test(token))) {
    throw new Error("Invalid stream cursor");
  }
  return parsed;
}

function after(left, right) {
  if (!right) return true;
  if (left === right) return false;
  const numeric = /^\d+(?:-\d+)?$/.test(left) && /^\d+(?:-\d+)?$/.test(right);
  if (!numeric) return left !== right;
  const a = left.split("-").map(BigInt);
  const b = right.split("-").map(BigInt);
  return a[0] > b[0] || (a[0] === b[0] && (a[1] ?? 0n) > (b[1] ?? 0n));
}

function payment(record, explorerBase) {
  return {
    id: record.id, from: record.from, to: record.to, amount: record.amount,
    asset_type: record.asset_type, asset_code: record.asset_code || "XLM",
    transaction_hash: record.transaction_hash, created_at: record.created_at,
    ...mapTransactionFee(record.transaction),
    ...(typeof record.transaction?.memo_type === "string" ? {
      memo_type: record.transaction.memo_type, memo: record.transaction.memo ?? null,
      memo_bytes: record.transaction.memo_bytes ?? null,
    } : {}),
    explorerUrl: `${explorerBase}/tx/${record.transaction_hash}`,
  };
}

/** One instance belongs to one Express app. Horizon builders are never shared across requests. */
export function createStreamGateway({ serverFor, invalidate, limits = {} }) {
  const settings = { ...STREAM_LIMITS, ...limits };
  const streams = new Map();
  const clients = new Set();
  const counts = new Map();
  let closed = false;

  function send(client, type, data, id) {
    if (client.closed) return;
    const frame = `${type ? `event: ${type}\n` : ""}${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
    // writableLength includes data already queued by Node for this socket.
    if (client.res.writableLength + Buffer.byteLength(frame) > settings.sendBytes) {
      client.res.write('event: slow-consumer\ndata: {"reason":"send buffer exceeded"}\n\n');
      detach(client);
      return;
    }
    client.res.write(frame);
  }

  function detach(client) {
    if (client.closed) return;
    client.closed = true;
    clearInterval(client.heartbeat);
    clients.delete(client);
    const count = counts.get(client.address) - 1;
    if (count) counts.set(client.address, count);
    else counts.delete(client.address);
    for (const stream of client.streams) {
      stream.clients.delete(client);
      if (!stream.clients.size) {
        stream.linger = setTimeout(() => {
          if (stream.clients.size) return;
          stop(stream);
          streams.delete(stream.key);
        }, settings.lingerMs);
        stream.linger.unref?.();
      }
    }
    client.res.end();
  }

  function stop(stream) {
    stream.generation++;
    clearTimeout(stream.retry);
    clearTimeout(stream.linger);
    stream.stop?.();
    stream.stop = null;
    stream.retry = null;
  }

  function open(stream) {
    stream.retry = null;
    if (closed || !stream.clients.size) return;
    const generation = ++stream.generation;
    try {
      let builder = serverFor(stream.network)[stream.type]().forAccount(stream.account).cursor(stream.lastToken || "now");
      if (stream.type === "payments" && typeof builder.join === "function") builder = builder.join("transactions");
      stream.stop = builder.stream({
        onmessage(record) {
          if (generation !== stream.generation || !record?.paging_token) return;
          const token = String(record.paging_token);
          if (!after(token, stream.lastToken)) return;
          stream.attempt = 0;
          stream.lastToken = token;
          stream.buffer.push(record);
          if (stream.buffer.length > settings.replay) stream.buffer.shift();
          invalidate(stream.network, stream.account);
          for (const client of stream.clients) deliver(client, stream, record);
        },
        onerror() {
          if (generation !== stream.generation || closed) return;
          stream.generation++;
          stream.stop?.();
          stream.stop = null;
          for (const client of stream.clients) send(client, "reconnecting", { type: stream.type });
          stream.retry = setTimeout(() => open(stream), Math.min(30000, 500 * 2 ** stream.attempt++));
          stream.retry.unref?.();
        },
      });
    } catch {
      for (const client of stream.clients) send(client, "reconnecting", { type: stream.type });
      stream.retry = setTimeout(() => open(stream), Math.min(30000, 500 * 2 ** stream.attempt++));
      stream.retry.unref?.();
    }
  }

  function deliver(client, stream, record) {
    if (client.closed) return;
    const token = String(record.paging_token);
    if (!after(token, client.cursors[stream.type])) return;
    if (client.replaying.has(stream.type)) {
      client.pending.get(stream.type).push(record);
      if (client.pending.get(stream.type).length > settings.replay) {
        send(client, "slow-consumer", { reason: "replay queue exceeded" });
        detach(client);
      }
      return;
    }
    client.cursors[stream.type] = token;
    if (stream.type === "payments" && record.type !== "payment") return;
    send(client, stream.type === "payments" ? "payment" : "effect",
      stream.type === "payments" ? payment(record, client.explorerBase) : record,
      encodeStreamId(client.cursors));
  }

  async function replay(client, stream, cursor) {
    if (!cursor) return;
    const snapshot = stream.lastToken;
    if (snapshot && !after(snapshot, cursor)) return;
    // The cursor itself must still be present. Otherwise Horizon supplies the gap.
    const index = stream.buffer.findIndex((record) => String(record.paging_token) === cursor);
    if (index >= 0) {
      for (const record of stream.buffer.slice(index + 1)) deliverReplay(client, stream, record);
      return;
    }
    let token = cursor;
    // Horizon pages after a cursor. Stop at the snapshot, then drain live events.
    while (!client.closed && (!snapshot || after(snapshot, token))) {
      let builder = serverFor(stream.network)[stream.type]().forAccount(stream.account).order("asc").cursor(token).limit(200);
      if (stream.type === "payments" && typeof builder.join === "function") builder = builder.join("transactions");
      const page = await builder.call();
      if (!page.records?.length) break;
      for (const record of page.records) {
        const next = String(record.paging_token);
        if (!after(next, token)) continue;
        token = next;
        if (snapshot && after(next, snapshot)) return;
        deliverReplay(client, stream, record);
      }
      if (page.records.length < 200) break;
    }
  }

  function deliverReplay(client, stream, record) {
    client.replaying.delete(stream.type);
    deliver(client, stream, record);
    client.replaying.add(stream.type);
  }

  async function join(client, stream, cursor) {
    try {
      await replay(client, stream, cursor);
      if (client.closed) return;
      client.replaying.delete(stream.type);
      for (const record of client.pending.get(stream.type)) deliver(client, stream, record);
      client.pending.delete(stream.type);
    } catch {
      send(client, "replay-error", { type: stream.type, reason: "Could not resume from Horizon" });
      detach(client);
    }
  }

  function handle(req, res, network) {
    if (closed) return res.status(503).json({ error: "Stream gateway is shutting down" });
    const { address: account } = req.params;
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(account)) return res.status(400).json({ error: "Invalid Stellar public key" });
    const rawTypes = req.query.types ?? "payments,effects";
    if (typeof rawTypes !== "string") return res.status(400).json({ error: "Invalid stream types" });
    const types = rawTypes.split(",");
    if (!types.length || new Set(types).size !== types.length || types.some((type) => !TYPES.includes(type))) return res.status(400).json({ error: "Invalid stream types" });
    let cursors;
    try {
      cursors = decodeStreamId(req.get("Last-Event-ID"));
      if (!req.get("Last-Event-ID") && req.query.cursor) {
        if (typeof req.query.cursor !== "string" || !/^\d+(?:-\d+)?$/.test(req.query.cursor)) throw new Error();
        cursors.payments = req.query.cursor;
      }
    } catch { return res.status(400).json({ error: "Invalid stream cursor" }); }
    // socket.remoteAddress is peer controlled only at the network layer; ignore forwarding headers.
    const address = req.socket.remoteAddress;
    if ((counts.get(address) || 0) >= settings.perClient || clients.size >= settings.connections) return res.status(429).json({ error: "Stream connection limit reached" });
    const needed = types.filter((type) => !streams.has(`${network.network}:${account}:${type}`));
    if (streams.size + needed.length > settings.upstreams) return res.status(503).json({ error: "Upstream stream limit reached" });
    res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
    res.flushHeaders();
    const client = { res, address, explorerBase: network.explorerBase, cursors: { ...cursors }, closed: false,
      streams: [], replaying: new Set(types), pending: new Map(types.map((type) => [type, []])) };
    clients.add(client);
    counts.set(address, (counts.get(address) || 0) + 1);
    req.on("close", () => detach(client));
    client.heartbeat = setInterval(() => {
      if (client.closed) return;
      if (res.writableLength + 13 > settings.sendBytes) {
        res.write('event: slow-consumer\ndata: {"reason":"send buffer exceeded"}\n\n');
        detach(client);
      } else res.write(": heartbeat\n\n");
    }, settings.heartbeatMs);
    client.heartbeat.unref?.();
    send(client, "ready", { types });
    for (const type of types) {
      const key = `${network.network}:${account}:${type}`;
      let stream = streams.get(key);
      if (!stream) {
        stream = { key, network: network.network, account, type, clients: new Set(), buffer: [], lastToken: null, generation: 0, attempt: 0 };
        streams.set(key, stream);
      }
      clearTimeout(stream.linger);
      stream.clients.add(client);
      client.streams.push(stream);
      if (!stream.stop && !stream.retry) open(stream);
      void join(client, stream, cursors[type]);
    }
  }

  function shutdown() {
    closed = true;
    for (const client of [...clients]) { send(client, "shutdown", { reason: "server stopping" }); detach(client); }
    for (const stream of streams.values()) stop(stream);
    streams.clear();
  }
  return { handle, shutdown };
}
