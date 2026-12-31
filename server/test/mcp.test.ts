import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const { createMcpServer, handleMcp } = await import("../src/mcp");

async function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

function body(result: Awaited<ReturnType<Client["callTool"]>>) {
  return JSON.parse((result.content as { text: string }[])[0].text);
}

test("exposes three read-only tools", async () => {
  const { tools } = await (await connect()).listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["get_claim_requirements", "get_insurer_form_guide", "list_supported_claims"]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
});

test("Menora dental requirements: receipt and form required, the app's cover page left out", async () => {
  const client = await connect();
  for (const insurer of ["menora", "מנורה"]) {
    const r = body(await client.callTool({ name: "get_claim_requirements", arguments: { insurer, claim_type: "dental" } }));
    assert.equal(r.verified, true);
    assert.deepEqual(r.required.map((x: { key: string }) => x.key).sort(), ["insurer_form", "receipt"]);
    assert.ok(!r.only_if_condition_applies.some((x: { key: string }) => x.key === "claim_form"));
    assert.match(r.submission.online_url, /^https:\/\/meforms\.menora\.co\.il\//);
  }
});

test("unknown insurer is an error that says not to guess", async () => {
  const r = await (await connect()).callTool({ name: "get_claim_requirements", arguments: { insurer: "ביטוח דמיוני", claim_type: "dental" } });
  assert.equal(r.isError, true);
  assert.match((r.content as { text: string }[])[0].text, /Do not guess/);
});

test("form guide for Menora dental; missing guide is an error", async () => {
  const client = await connect();
  const g = body(await client.callTool({ name: "get_insurer_form_guide", arguments: { insurer: "menora", claim_type: "dental" } }));
  assert.ok(g.form_guide.includes("טווח שיניים לפי רבע פה"));
  const none = await client.callTool({ name: "get_insurer_form_guide", arguments: { insurer: "harel", claim_type: "dental" } });
  assert.equal(none.isError, true);
});

test("answers over HTTP without a session or sign-in", async () => {
  const res = await handleMcp(
    new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.result.tools.length, 3);
});
