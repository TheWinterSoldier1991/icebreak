import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const api = "http://127.0.0.1:54321";
const app = "http://127.0.0.1:3187";
const users = 500;
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(api, process.env.SERVICE_ROLE_KEY, options);
const key = process.env.ANON_KEY;
const run = randomUUID();

async function prepare(index) {
  const email = `icebreak-${run}-${index}@example.com`;
  const password = `Qa!${randomUUID()}`;
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error) throw created.error;
  const client = createClient(api, key, options);
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
  const description = `QA deposit ${index}`;
  const deposited = await client.rpc("create_transaction", {
    p_amount_cents: 10000 + index, p_description: description, p_type: "income",
  });
  if (deposited.error) throw deposited.error;
  return { token: data.session.access_token, description };
}

async function dashboard({ token, description }) {
  const html = await fetch(app, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  assert.equal(html.status, 200);
  assert.match(await html.text(), /IcebreaK/);
  const response = await fetch(api + "/rest/v1/rpc/budget_snapshot", {
    method: "POST", headers: { apikey: key, Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: "{}", signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200);
  const budget = await response.json();
  assert.equal(budget.categories.length, 6);
  assert.equal(budget.transactions.length, 1);
  assert.equal(budget.transactions[0].description, description);
}

const sessions = [];
for (let i = 0; i < users; i += 10) {
  sessions.push(...await Promise.all(Array.from({ length: 10 }, (_, offset) => prepare(i + offset))));
}
console.log("Prepared 500 independent budgets and signed-in sessions.");
await dashboard(sessions[0]);
const start = performance.now();
const results = await Promise.allSettled(sessions.map(async session => {
  await dashboard(session);
  return performance.now() - start;
}));
const times = results.filter(result => result.status === "fulfilled").map(result => result.value).sort((a,b) => a-b);
const elapsed = performance.now() - start;
console.log(JSON.stringify({
  users, passed: times.length, elapsedMs: Math.round(elapsed),
  p95Ms: times.length ? Math.round(times[Math.ceil(times.length * 0.95)-1]) : null,
}));
const failure = results.find(result => result.status === "rejected");
if (failure) throw failure.reason;
assert.ok(elapsed < 5000, "500 signed-in dashboard HTTP reads must complete within 5 seconds.");
