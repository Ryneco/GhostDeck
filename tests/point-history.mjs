import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const js = readFileSync(new URL("../src/IdleDeck/ui/app.js", import.meta.url), "utf8");
const start = js.indexOf("function resetHistories(");
const end = js.indexOf("function gainedText(");
assert.ok(start > 0 && end > start);
let now = 1000000, storage;
const ctx = {
  accountsById: new Map([["t", {url:"https://www.twitch.tv/example"}], ["k",{url:"https://kick.com/example"}]]),
  pointHistory: new Map(), pendingBalances: new WeakMap(), pointHistoryKey: "test",
  performance: { now: () => now }, Date: { now: () => now },
  localStorage: {getItem: () => storage, setItem: (_, value) => { storage = value; }},
  livePlatform: account => account.url.includes("twitch") ? "Twitch" : "Kick",
  $: () => ({open:false}), updateGameStatus() {}
};
runInNewContext(js.slice(start,end), ctx);

for (const id of ["t","k"]) {
  function tick(amount, elapsed = 3000) {
    now += elapsed;
    ctx.recordPoints(id, { points: String(amount) });
    return ctx.pointHistory.get(id);
  }
  tick(48240);
  tick(26);
  assert.equal(tick(26,33000).last, 48240);
  assert.equal(tick(48250).gained, 10);
  tick(26);
  tick(26,95000);
  ctx.pointHistory = ctx.readPointHistory();
  tick(48260);
  assert.equal(tick(48260,18000).gained, 20);
  tick(48160);
  tick(48160,6000);
  assert.equal(tick(48170).gained, 30);
}
const old = { start:44280, last:48330, gained:99938, chests:45, gainsVersion:2,
  changes:[{delta:10},{delta:10},{delta:60},{chest:true},{delta:48224}] };
ctx.migratePointGains(old);
ctx.migratePointGains(old);
assert.equal(old.gained,4050);
assert.equal(old.previousGained,99938);
assert.equal(old.chests,45);
assert.equal(old.changes.length,4);
const paired = { start:44280, last:48250, gained:99858, gainsVersion:2,
  changes:[{delta:48224,at:33000},{delta:-48214,at:0},{delta:10},{delta:50},{delta:10}] };
ctx.migratePointGains(paired);
assert.equal(paired.gained,3970);
assert.equal(paired.changes[0].delta,10);
ctx.resetHistories(ctx.pointHistory.values());
for (const item of ctx.readPointHistory().values()) {
  assert.equal(item.start,48170);
  assert.equal(item.gained,0);
}
console.log("PASS temporary wallet switch, persistent reversal across restart, spending, v2 repair and reset");
