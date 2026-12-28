import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  applyConfigChangeToXml,
  applyItemSwapToXml,
  applyPassiveDeltaToXml,
  applySimChangeToXml,
  applySkillChangeToXml,
  computeDeltaMetrics,
  extractConfigComparison,
  extractGuideItemText,
  getCalculatedSummary,
  simulateBatchChanges,
  WarmLuaWorker,
  type CalculatedSummary,
  type LuaWorkerRequest,
  type WorkerProcessLike
} from "../src/lua-worker.js";
import { Poe2McpError } from "../src/types.js";

const BASE_POE2_XML = `<PathOfBuilding2>
  <Build level="20" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes="10,20,30"/></Tree>
  <Items activeItemSet="1">
    <Item id="1">Rarity: NORMAL
Iron Ring
Unique ID: test1
Implicits: 0
+10 to maximum Life
    </Item>
    <ItemSet id="1">
      <Slot name="Ring 1" itemId="1"/>
    </ItemSet>
  </Items>
  <Skills><SkillSet id="1"/></Skills>
  <Config>
    <Input name="useFrenzyCharges" boolean="false"/>
  </Config>
</PathOfBuilding2>`;

const GUIDE_POE2_XML = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes="10,20,30,40"/></Tree>
  <Items activeItemSet="1">
    <Item id="7">Rarity: RARE
Guide Ring
Ruby Ring
Unique ID: guide7
Implicits: 0
+60 to maximum Life
+30% to Fire Resistance
    </Item>
    <ItemSet id="1">
      <Slot name="Ring 1" itemId="7"/>
    </ItemSet>
  </Items>
  <Skills><SkillSet id="1"/></Skills>
  <Config>
    <Input name="useFrenzyCharges" boolean="true"/>
    <Input name="enemyIsBoss" string="Pinnacle"/>
  </Config>
</PathOfBuilding2>`;

class MockWorkerProcess extends EventEmitter implements WorkerProcessLike {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;

  constructor(onRequest: (req: LuaWorkerRequest, proc: MockWorkerProcess) => void) {
    super();
    let buffer = "";
    this.stdin.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
        if (!line) continue;
        const req = JSON.parse(line) as LuaWorkerRequest;
        onRequest(req, this);
      }
    });
  }

  emitStdout(text: string): void {
    this.stdout.write(text, "utf8");
  }

  kill(): boolean {
    if (this.killed) return false;
    this.killed = true;
    this.exitCode = 0;
    this.stdin.end();
    this.stdout.end();
    this.emit("exit", 0, null);
    return true;
  }
}

test("WarmLuaWorker handles NDJSON framing, ignores stdout noise, and returns CalculatedSummary", async () => {
  const worker = new WarmLuaWorker({
    spawnProcess: () =>
      new MockWorkerProcess((req, proc) => {
        if (req.op === "eval_build") {
          proc.emitStdout("PoB2 startup banner noise\n");
          proc.emitStdout("Loading tree...\n");
          proc.emitStdout(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                offense: { mainSkill: "Charged Slash", totalDps: 123.45, hitDps: 110.2, critChance: 12.5 },
                defense: {
                  life: 518,
                  energyShield: 40,
                  evasion: 200,
                  armour: 150,
                  resistances: { fire: 30, cold: 20, lightning: 15, chaos: 0 }
                },
                unparsedModLines: ["Unrecognized custom mod"]
              }
            })}\n`
          );
        }
      })
  });

  try {
    const summary = await getCalculatedSummary(worker, "C:\\mock\\engine", BASE_POE2_XML);
    assert.equal(summary.offense.mainSkill, "Charged Slash");
    assert.equal(summary.offense.totalDps, 123.45);
    assert.equal(summary.offense.hitDps, 110.2);
    assert.equal(summary.offense.critChance, 12.5);
    assert.equal(summary.defense.life, 518);
    assert.equal(summary.defense.energyShield, 40);
    assert.equal(summary.defense.resistances.fire, 30);
    assert.deepEqual(summary.unparsedModLines, ["Unrecognized custom mod"]);
  } finally {
    await worker.dispose();
  }
});

test("WarmLuaWorker propagates ok:false errors and recycles on malformed JSON frame", async () => {
  let spawnCount = 0;
  const worker = new WarmLuaWorker({
    spawnProcess: () => {
      spawnCount += 1;
      const instance = spawnCount;
      return new MockWorkerProcess((req, proc) => {
        if (req.op !== "eval_build") return;
        if (instance === 1) {
          proc.emitStdout(`${JSON.stringify({ id: req.id, ok: false, error: "Bad XML input" })}\n`);
        } else if (instance === 2) {
          proc.emitStdout("{bad-json-frame\n");
        } else {
          proc.emitStdout(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                offense: { mainSkill: "Default", totalDps: 10 },
                defense: { life: 278, energyShield: 0, resistances: {} },
                unparsedModLines: []
              }
            })}\n`
          );
        }
      });
    }
  });

  try {
    await assert.rejects(
      () => getCalculatedSummary(worker, "C:\\mock\\engine", BASE_POE2_XML),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_WORKER_EVAL_FAILED"
    );

    // Force recycle by switching engineDir so instance 2 spawns and emits malformed JSON
    await assert.rejects(
      () => getCalculatedSummary(worker, "C:\\mock\\engine2", BASE_POE2_XML),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_WORKER_PROTOCOL"
    );
    assert.equal(worker.getStats().running, false);

    // Next call spawns instance 3 cleanly
    const recovered = await getCalculatedSummary(worker, "C:\\mock\\engine2", BASE_POE2_XML);
    assert.equal(recovered.defense.life, 278);
    assert.equal(spawnCount, 3);
  } finally {
    await worker.dispose();
  }
});

test("WarmLuaWorker enforces wall-clock timeout and recycles timed-out process", async () => {
  let spawnCount = 0;
  let firstKilled = false;
  const worker = new WarmLuaWorker({
    spawnProcess: () => {
      spawnCount += 1;
      const instance = spawnCount;
      const proc = new MockWorkerProcess((req, p) => {
        if (instance === 1) {
          // Never respond to trigger timeout
          return;
        }
        p.emitStdout(
          `${JSON.stringify({
            id: req.id,
            ok: true,
            result: {
              offense: { mainSkill: "Default", totalDps: 5 },
              defense: { life: 300, energyShield: 0, resistances: {} },
              unparsedModLines: []
            }
          })}\n`
        );
      });
      if (instance === 1) {
        const origKill = proc.kill.bind(proc);
        proc.kill = () => {
          firstKilled = true;
          return origKill();
        };
      }
      return proc;
    }
  });

  try {
    await assert.rejects(
      () => getCalculatedSummary(worker, "C:\\mock\\engine", BASE_POE2_XML, 40),
      (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_WORKER_TIMEOUT"
    );
    assert.equal(firstKilled, true);
    assert.equal(worker.getStats().running, false);

    const next = await getCalculatedSummary(worker, "C:\\mock\\engine", BASE_POE2_XML, 500);
    assert.equal(next.defense.life, 300);
    assert.equal(spawnCount, 2);
  } finally {
    await worker.dispose();
  }
});

test("WarmLuaWorker recycles after maxCalls and shuts down on idle TTL", async () => {
  let spawnCount = 0;
  const worker = new WarmLuaWorker({
    maxCalls: 2,
    idleTtlMs: 40,
    spawnProcess: () => {
      spawnCount += 1;
      return new MockWorkerProcess((req, proc) => {
        proc.emitStdout(`${JSON.stringify({ id: req.id, ok: true })}\n`);
      });
    }
  });

  try {
    await worker.send("C:\\mock\\engine", { op: "ping" });
    assert.equal(worker.getStats().running, true);
    assert.equal(worker.getStats().callCount, 1);

    await worker.send("C:\\mock\\engine", { op: "ping" });
    // Reached maxCalls=2 -> auto-recycled immediately
    assert.equal(worker.getStats().running, false);
    assert.equal(spawnCount, 1);

    await worker.send("C:\\mock\\engine", { op: "ping" });
    assert.equal(spawnCount, 2);
    assert.equal(worker.getStats().running, true);

    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(worker.getStats().running, false);
  } finally {
    await worker.dispose();
  }
});

test("XML mutation helpers swap items, mutate passive nodes, and detect config divergence", () => {
  const swapped = applyItemSwapToXml(BASE_POE2_XML, "Ring 1", "Rarity: RARE\nTest & <Ring>\n+50 to maximum Life");
  assert.match(swapped, /<Item id="2">Rarity: RARE\nTest &amp; &lt;Ring&gt;/);
  assert.match(swapped, /<Slot name="Ring 1" itemId="2"\/>/);

  const addedSlot = applyItemSwapToXml(BASE_POE2_XML, "Ring 2", "Rarity: NORMAL\nSapphire Ring\n+20% to Cold Resistance");
  assert.match(addedSlot, /<Slot name="Ring 1" itemId="1"\/>/);
  assert.match(addedSlot, /<Slot name="Ring 2" itemId="2"\/>/);

  const guideItem = extractGuideItemText(GUIDE_POE2_XML, "7");
  assert.ok(guideItem?.includes("+60 to maximum Life"));
  assert.equal(extractGuideItemText(GUIDE_POE2_XML, "999"), null);

  const mutatedPassives = applyPassiveDeltaToXml(BASE_POE2_XML, [40, 50, 10], [20]);
  assert.match(mutatedPassives, /<Spec treeVersion="1_0" nodes="10,30,40,50"\/>/);

  const comparison = extractConfigComparison(BASE_POE2_XML, GUIDE_POE2_XML);
  assert.equal(comparison.hasDivergence, true);
  assert.deepEqual(comparison.unmetPrerequisites, ["useFrenzyCharges", "enemyIsBoss"]);
  assert.match(comparison.mergedXml, /name="useFrenzyCharges" boolean="true"/);
});

test("applyItemSwapToXml handles self-closing ItemSet and extractConfigComparison detects skill divergence", () => {
  const selfClosingXml = `<PathOfBuilding2>
  <Build level="20" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes=""/></Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1">
        <Gem nameSpec="Charged Slash" level="10" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config activeConfigSet="1"><ConfigSet id="1" title="Default"/></Config>
</PathOfBuilding2>`;

  const swapped = applyItemSwapToXml(selfClosingXml, "Ring 1", "Rarity: NORMAL\nIron Ring\nImplicits: 0\n+50 to maximum Life");
  assert.equal((swapped.match(/<ItemSet\b/g) ?? []).length, 1);
  assert.match(swapped, /<Slot name="Ring 1" itemId="1"\/>/);
  assert.match(swapped, /<\/ItemSet>/);

  const guideSkillsOnlyXml = `<PathOfBuilding2>
  <Build level="20" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="2"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes=""/></Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" slot="Body Armour">
        <Gem nameSpec="Leap Slam" level="10" quality="0" enabled="true"/>
      </Skill>
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1">
        <Gem nameSpec="Cyclone" level="10" quality="0" enabled="true"/>
        <Gem nameSpec="Rapid Attacks I" level="10" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config activeConfigSet="1"><ConfigSet id="1" title="Default"/></Config>
</PathOfBuilding2>`;

  const comparison = extractConfigComparison(selfClosingXml, guideSkillsOnlyXml);
  assert.equal(comparison.hasDivergence, true);
  assert.ok(comparison.unmetPrerequisites.includes("skill:Cyclone"));
  assert.ok(comparison.unmetPrerequisites.includes("gem:Rapid Attacks I"));
  assert.match(comparison.mergedXml, /nameSpec="Cyclone"/);
  assert.match(comparison.mergedXml, /mainSocketGroup="2"/);
});

test("simulateBatchChanges computes dual-labeled deltas, unparsedModLines, and isolates candidate errors", async () => {
  const worker = new WarmLuaWorker({
    spawnProcess: () =>
      new MockWorkerProcess((req, proc) => {
        if (req.op !== "eval_build") return;
        const xml = req.xml;
        const hasFrenzy = xml.includes('name="useFrenzyCharges" boolean="true"');
        const hasLife60 = xml.includes("+60 to maximum Life");
        const hasNode40 = xml.includes("nodes=\"10,20,30,40\"");

        let life = 500;
        let dps = hasFrenzy ? 200 : 100;
        let fireRes = 30;
        const unparsedModLines: string[] = [];

        if (hasLife60) {
          life += 60;
          fireRes += 30;
          dps += hasFrenzy ? 20 : 10;
          unparsedModLines.push("Gain 1% Spirit per 1000 Armour");
        }
        if (hasNode40) {
          dps += hasFrenzy ? 40 : 15;
        }

        proc.emitStdout(
          `${JSON.stringify({
            id: req.id,
            ok: true,
            result: {
              offense: { mainSkill: "Charged Slash", totalDps: dps },
              defense: {
                life,
                energyShield: 50,
                resistances: { fire: fireRes, cold: 20, lightning: 20, chaos: 0 }
              },
              unparsedModLines
            }
          })}\n`
        );
      })
  });

  try {
    const results = await simulateBatchChanges(
      worker,
      "C:\\mock\\engine",
      BASE_POE2_XML,
      [
        { kind: "item_swap", candidateId: "cand_guide_ring", slot: "Ring 1", source: { guideItemId: "7" } },
        { kind: "passive_delta", candidateId: "cand_node_40", addNodeIds: [40] },
        { kind: "item_swap", candidateId: "cand_missing", slot: "Ring 1", source: { guideItemId: "999" } }
      ],
      GUIDE_POE2_XML
    );

    assert.equal(results.length, 3);

    const ringRes = results[0];
    assert.equal(ringRes.candidateId, "cand_guide_ring");
    assert.equal(ringRes.currentConfigDelta?.lifeDelta, 60);
    assert.equal(ringRes.currentConfigDelta?.totalDpsDelta, 10);
    assert.equal(ringRes.currentConfigDelta?.resistanceDeltas.fire, 30);
    assert.equal(ringRes.guideAlignedConfigDelta?.delta.totalDpsDelta, 20);
    assert.deepEqual(ringRes.guideAlignedConfigDelta?.unmetPrerequisites, ["useFrenzyCharges", "enemyIsBoss"]);
    assert.deepEqual(ringRes.unparsedModLines, ["Gain 1% Spirit per 1000 Armour"]);

    const passiveRes = results[1];
    assert.equal(passiveRes.currentConfigDelta?.totalDpsDelta, 15);
    assert.equal(passiveRes.guideAlignedConfigDelta?.delta.totalDpsDelta, 40);

    const missingRes = results[2];
    assert.equal(missingRes.candidateId, "cand_missing");
    assert.ok(missingRes.error?.includes("999"));
  } finally {
    await worker.dispose();
  }
});

const REAL_ENGINE_DIR =
  process.env.POE2_TEST_ENGINE_DIR?.trim() ||
  path.join(process.env.LOCALAPPDATA ?? "", "poe2-mcp", "engine", "v0.28.0");

function hasRealEngine(): boolean {
  if (process.platform !== "win32") return false;
  try {
    return (
      fs.existsSync(path.join(REAL_ENGINE_DIR, "lua51.dll")) &&
      fs.existsSync(path.join(REAL_ENGINE_DIR, "HeadlessWrapper.lua"))
    );
  } catch {
    return false;
  }
}

test("applyPassiveDeltaToXml mutates only the active Spec when multiple Specs exist", () => {
  const multiSpecSelfClosing = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="2">
    <Spec treeVersion="1_0" nodes="1,2,3"/>
    <Spec treeVersion="1_0" nodes="10,20,30"/>
    <Spec treeVersion="1_0" nodes="100,200"/>
  </Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills><SkillSet id="1"/></Skills>
  <Config/>
</PathOfBuilding2>`;

  const updated = applyPassiveDeltaToXml(multiSpecSelfClosing, [40, 50], [20]);
  assert.match(updated, /<Spec treeVersion="1_0" nodes="1,2,3"\/>/);
  assert.match(updated, /<Spec treeVersion="1_0" nodes="10,30,40,50"\/>/);
  assert.match(updated, /<Spec treeVersion="1_0" nodes="100,200"\/>/);

  const multiSpecOpenClose = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="2">
    <Spec treeVersion="1_0" nodes="1,2"><URL>u1</URL></Spec>
    <Spec treeVersion="1_0" nodes="10,20"><URL>u2</URL></Spec>
  </Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills><SkillSet id="1"/></Skills>
  <Config/>
</PathOfBuilding2>`;

  const updatedOpenClose = applyPassiveDeltaToXml(multiSpecOpenClose, [30], [10]);
  assert.match(updatedOpenClose, /<Spec treeVersion="1_0" nodes="1,2"><URL>u1<\/URL><\/Spec>/);
  assert.match(updatedOpenClose, /<Spec treeVersion="1_0" nodes="20,30"><URL>u2<\/URL><\/Spec>/);
});

test("applySkillChangeToXml handles setMainSocketGroup, removeSupports, replaceGem, and addSupports", () => {
  const skillXml = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes="10"/></Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills activeSkillSet="2">
    <SkillSet id="1">
      <Skill enabled="true" slot="Body Armour">
        <Gem nameSpec="Spark" level="10" quality="0" enabled="true"/>
        <Gem nameSpec="Arcane Tempo" level="10" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
    <SkillSet id="2">
      <Skill enabled="true" slot="Weapon 1">
        <Gem nameSpec="Leap Slam" level="10" quality="0" enabled="true"/>
      </Skill>
      <Skill enabled="true" slot="Body Armour">
        <Gem nameSpec="Charged Slash" level="12" quality="5" enabled="true"/>
        <Gem nameSpec="Old Support" level="10" quality="0" enabled="true"/>
        <Gem nameSpec="Melee Physical Damage" level="15" quality="10" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config/>
</PathOfBuilding2>`;

  const updated = applySkillChangeToXml(skillXml, {
    kind: "skill_change",
    candidateId: "skill_opt",
    setMainSocketGroup: 2,
    removeSupports: ["old support"],
    replaceGem: { from: "melee physical damage", to: "Concentrated Effect", level: 20, quality: 20 },
    addSupports: [{ nameSpec: "Fast & Furious", level: 19, quality: 10 }]
  });

  assert.match(updated, /<Build[^>]*mainSocketGroup="2"/);
  assert.doesNotMatch(updated, /nameSpec="Old Support"/);
  assert.match(updated, /<Gem nameSpec="Concentrated Effect" level="20" quality="20" enabled="true"\/>/);
  assert.match(updated, /<Gem nameSpec="Fast &amp; Furious" level="19" quality="10" enabled="true"\/>/);
  // Inactive SkillSet 1 should remain untouched
  assert.match(updated, /<Gem nameSpec="Spark" level="10" quality="0" enabled="true"\/>/);

  const explicitGroup = applySkillChangeToXml(skillXml, {
    kind: "skill_change",
    candidateId: "skill_group_1",
    socketGroupIndex: 1,
    addSupports: [{ nameSpec: "Faster Attacks" }]
  });
  assert.match(explicitGroup, /<Gem nameSpec="Leap Slam"[\s\S]*?<Gem nameSpec="Faster Attacks" level="20" quality="0" enabled="true"\/>/);
});

test("applyConfigChangeToXml upserts inputs on self-closing Config and existing ConfigSet with escaping", () => {
  const selfClosingConfigXml = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes="10"/></Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills><SkillSet id="1"/></Skills>
  <Config/>
</PathOfBuilding2>`;

  const expanded = applyConfigChangeToXml(selfClosingConfigXml, {
    kind: "config_change",
    candidateId: "cfg_1",
    inputs: [
      { name: "useFrenzyCharges", boolean: true },
      { name: "enemyLevel", number: 82 },
      { name: "customLabel", string: 'Boss "A&B" <Tier>' }
    ]
  });

  assert.doesNotMatch(expanded, /<Config\/>/);
  assert.match(expanded, /<Input name="useFrenzyCharges" boolean="true"\/>/);
  assert.match(expanded, /<Input name="enemyLevel" number="82"\/>/);
  assert.match(expanded, /<Input name="customLabel" string="Boss &quot;A&amp;B&quot; &lt;Tier&gt;"\/>/);

  const configSetXml = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes="10"/></Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills><SkillSet id="1"/></Skills>
  <Config activeConfigSet="2">
    <ConfigSet id="1" title="Default">
      <Input name="useFrenzyCharges" boolean="false"/>
    </ConfigSet>
    <ConfigSet id="2" title="Bossing">
      <Input name="useFrenzyCharges" boolean="false"/>
    </ConfigSet>
  </Config>
</PathOfBuilding2>`;

  const updatedSet = applyConfigChangeToXml(configSetXml, {
    kind: "config_change",
    candidateId: "cfg_set",
    inputs: [
      { name: "useFrenzyCharges", boolean: true },
      { name: "enemyIsBoss", string: "Pinnacle" }
    ]
  });

  assert.match(
    updatedSet,
    /<ConfigSet id="1" title="Default">\s*<Input name="useFrenzyCharges" boolean="false"\/>\s*<\/ConfigSet>/
  );
  assert.match(
    updatedSet,
    /<ConfigSet id="2" title="Bossing">[\s\S]*?<Input name="useFrenzyCharges" boolean="true"\/>[\s\S]*?<Input name="enemyIsBoss" string="Pinnacle"\/>[\s\S]*?<\/ConfigSet>/
  );
});

test("applySimChangeToXml applies composite changes sequentially and rejects clipboard source", () => {
  const compositeXml = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="2">
    <Spec treeVersion="1_0" nodes="1,2"/>
    <Spec treeVersion="1_0" nodes="10,20"/>
  </Tree>
  <Items activeItemSet="1">
    <Item id="1">Rarity: NORMAL
Iron Ring
Implicits: 0
+10 to maximum Life
    </Item>
    <ItemSet id="1">
      <Slot name="Ring 1" itemId="1"/>
    </ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" slot="Body Armour">
        <Gem nameSpec="Charged Slash" level="10" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config/>
</PathOfBuilding2>`;

  const mutated = applySimChangeToXml(
    compositeXml,
    {
      kind: "composite",
      candidateId: "comp_1",
      steps: [
        { kind: "item_swap", candidateId: "s1", slot: "Ring 1", source: { guideItemId: "7" } },
        { kind: "passive_delta", candidateId: "s2", addNodeIds: [30], removeNodeIds: [10] },
        { kind: "skill_change", candidateId: "s3", addSupports: [{ nameSpec: "Concentrated Effect", level: 20, quality: 20 }] },
        { kind: "config_change", candidateId: "s4", inputs: [{ name: "useFrenzyCharges", boolean: true }] }
      ]
    },
    GUIDE_POE2_XML
  );

  assert.match(mutated, /\+60 to maximum Life/);
  assert.match(mutated, /<Spec treeVersion="1_0" nodes="1,2"\/>/);
  assert.match(mutated, /<Spec treeVersion="1_0" nodes="20,30"\/>/);
  assert.match(mutated, /nameSpec="Concentrated Effect"/);
  assert.match(mutated, /<Input name="useFrenzyCharges" boolean="true"\/>/);

  assert.throws(
    () =>
      applySimChangeToXml(compositeXml, {
        kind: "item_swap",
        candidateId: "clip_1",
        slot: "Ring 1",
        source: { clipboard: true }
      }),
    (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_INPUT"
  );
});

test("Extended CalculatedSummary normalization and computeDeltaMetrics handle new fields and unmetRequirements", async () => {
  const worker = new WarmLuaWorker({
    spawnProcess: () =>
      new MockWorkerProcess((req, proc) => {
        if (req.op !== "eval_build") return;
        proc.emitStdout(
          `${JSON.stringify({
            id: req.id,
            ok: true,
            result: {
              offense: {
                mainSkill: "Charged Slash",
                totalDps: 1000,
                hitDps: 900,
                critChance: 25,
                attackOrCastSpeed: 2.1,
                hitChance: 92,
                critMultiplier: 240,
                fullDps: 1100,
                dotDps: 100,
                manaCost: 42,
                manaRegen: 35
              },
              defense: {
                life: 1500,
                energyShield: 300,
                evasion: 800,
                armour: 1200,
                resistances: { fire: 75, cold: 75, lightning: 75, chaos: 10 },
                totalEhp: 9500,
                physMaxHit: 4200,
                fireMaxHit: 12000,
                coldMaxHit: 12000,
                lightningMaxHit: 12000,
                chaosMaxHit: 5000,
                blockChance: 35,
                lifeRegen: 80,
                esRegen: 25,
                movementSpeed: 120
              },
              attributes: {
                str: 80,
                dex: 60,
                int: 50,
                reqStr: 100,
                reqDex: 50,
                reqInt: 40
              },
              spirit: {
                used: 120,
                max: 100
              },
              passives: {
                keystones: ["Chaos Inoculation"],
                ascendancyNodes: ["Fatal Flourish"],
                notables: ["Sharp Edges"],
                nodeDetails: [{ id: 123, name: "Chaos Inoculation", kind: "keystone", stats: ["Maximum Life becomes 1"] }]
              },
              unparsedModLines: []
            }
          })}\n`
        );
      })
  });

  try {
    const candidate = await getCalculatedSummary(worker, "C:\\mock\\engine", BASE_POE2_XML);
    assert.equal(candidate.offense.attackOrCastSpeed, 2.1);
    assert.equal(candidate.offense.hitChance, 92);
    assert.equal(candidate.offense.critMultiplier, 240);
    assert.equal(candidate.offense.fullDps, 1100);
    assert.equal(candidate.offense.dotDps, 100);
    assert.equal(candidate.offense.manaCost, 42);
    assert.equal(candidate.offense.manaRegen, 35);

    assert.equal(candidate.defense.totalEhp, 9500);
    assert.equal(candidate.defense.physMaxHit, 4200);
    assert.equal(candidate.defense.fireMaxHit, 12000);
    assert.equal(candidate.defense.coldMaxHit, 12000);
    assert.equal(candidate.defense.lightningMaxHit, 12000);
    assert.equal(candidate.defense.chaosMaxHit, 5000);
    assert.equal(candidate.defense.blockChance, 35);
    assert.equal(candidate.defense.lifeRegen, 80);
    assert.equal(candidate.defense.esRegen, 25);
    assert.equal(candidate.defense.movementSpeed, 120);

    assert.deepEqual(candidate.spirit, { used: 120, max: 100 });
    assert.deepEqual(candidate.attributes?.unmetRequirements, ["Str 80/100", "Spirit 120/100"]);
    assert.deepEqual(candidate.passives?.keystones, ["Chaos Inoculation"]);
    assert.deepEqual(candidate.passives?.ascendancyNodes, ["Fatal Flourish"]);
    assert.deepEqual(candidate.passives?.notables, ["Sharp Edges"]);
    assert.equal(candidate.passives?.nodeDetails.length, 1);

    const base: CalculatedSummary = {
      offense: {
        mainSkill: "Charged Slash",
        totalDps: 800,
        hitChance: 88,
        manaCost: 30
      },
      defense: {
        life: 1400,
        energyShield: 250,
        resistances: { fire: 60, cold: 75, lightning: 75, chaos: 0 },
        totalEhp: 8000,
        physMaxHit: 3500
      },
      spirit: { used: 90, max: 100 },
      unparsedModLines: []
    };

    const delta = computeDeltaMetrics(base, candidate);
    assert.equal(delta.lifeDelta, 100);
    assert.equal(delta.energyShieldDelta, 50);
    assert.equal(delta.totalDpsDelta, 200);
    assert.equal(delta.totalDpsPercent, 25);
    assert.equal(delta.resistanceDeltas.fire, 15);
    assert.equal(delta.resistanceDeltas.chaos, 10);
    assert.equal(delta.totalEhpDelta, 1500);
    assert.equal(delta.physMaxHitDelta, 700);
    assert.equal(delta.manaCostDelta, 12);
    assert.equal(delta.spiritUsedDelta, 30);
    assert.equal(delta.hitChanceDelta, 4);
    assert.deepEqual(delta.unmetRequirements, ["Str 80/100", "Spirit 120/100"]);
  } finally {
    await worker.dispose();
  }
});

test("Optional real-engine PoB2 v0.28.0 smoke test", { skip: !hasRealEngine() }, async () => {
  const worker = new WarmLuaWorker();
  const smokeXml = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes=""/></Tree>
  <Items activeItemSet="1">
    <ItemSet id="1"/>
  </Items>
  <Skills><SkillSet id="1"/></Skills>
  <Config/>
</PathOfBuilding2>`;

  try {
    const base = await getCalculatedSummary(worker, REAL_ENGINE_DIR, smokeXml);
    assert.ok(base.defense.life > 0, `Expected positive base life, got ${base.defense.life}`);

    const sim = await simulateBatchChanges(worker, REAL_ENGINE_DIR, smokeXml, [
      {
        kind: "item_swap",
        candidateId: "iron_ring_50_life",
        slot: "Ring 1",
        source: {
          rawItemText: "Rarity: NORMAL\nIron Ring\nImplicits: 0\n+50 to maximum Life"
        }
      }
    ]);

    assert.equal(sim.length, 1);
    assert.equal(sim[0].error, undefined);
    assert.equal(sim[0].currentConfigDelta?.lifeDelta, 50);
  } finally {
    await worker.dispose();
  }
});
