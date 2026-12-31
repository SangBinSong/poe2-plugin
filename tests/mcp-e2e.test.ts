import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVER_ENTRY = path.join(REPO_ROOT, "dist", "src", "server.js");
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

function encodePob(xml: string): string {
  const compressed = zlib.deflateSync(Buffer.from(xml, "utf8"));
  return compressed.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function buildStringEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") {
      env[k] = v;
    }
  }
  return { ...env, ...overrides };
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const rec = result as { content?: unknown } | null | undefined;
  const content = Array.isArray(rec?.content) ? rec.content : [];
  const first = content[0] as { type?: string; text?: string } | undefined;
  assert.ok(first && first.type === "text" && typeof first.text === "string", "Expected JSON text tool response");
  return JSON.parse(first.text) as Record<string, unknown>;
}

const CHAR_LVL20_XML = `<PathOfBuilding2>
  <Build level="20" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes=""/></Tree>
  <Items activeItemSet="1">
    <Item id="1">Rarity: RARE
Starter Blade
Shortsword
Implicits: 0
10% increased Physical Damage
    </Item>
    <Item id="2">Rarity: NORMAL
Iron Ring
Implicits: 0
+10 to maximum Life
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="1"/>
      <Slot name="Ring 1" itemId="2"/>
    </ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1">
        <Gem nameSpec="Charged Slash" level="10" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config activeConfigSet="1">
    <ConfigSet id="1" title="Default">
      <Input name="buffOnslaught" boolean="false"/>
    </ConfigSet>
  </Config>
</PathOfBuilding2>`;

const CHAR_LVL40_XML = CHAR_LVL20_XML.replace('level="20"', 'level="40"');

const POE1_XML = `<PathOfBuilding>
  <Build level="40" className="Duelist" ascendClassName="None"/>
</PathOfBuilding>`;

const DUELIST_CYCLONE_GUIDE_XML = `<PathOfBuilding2>
  <Build level="40" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes=""/></Tree>
  <Items activeItemSet="1">
    <Item id="10">Rarity: RARE
Guide Blade
Shortsword
Implicits: 0
100% increased Physical Damage
Adds 10 to 20 Physical Damage
    </Item>
    <Item id="11">Rarity: RARE
Guide Ruby Ring
Ruby Ring
Implicits: 0
+60 to maximum Life
+30% to Fire Resistance
    </Item>
    <ItemSet id="1">
      <Slot name="Weapon 1" itemId="10"/>
      <Slot name="Ring 1" itemId="11"/>
    </ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1">
        <Gem nameSpec="Cyclone" level="10" quality="0" enabled="true"/>
        <Gem nameSpec="Rapid Attacks I" level="10" quality="0" enabled="true"/>
        <Gem nameSpec="Brutality I" level="10" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config activeConfigSet="1">
    <ConfigSet id="1" title="Default">
      <Input name="buffOnslaught" boolean="true"/>
      <Input name="enemyLevel" number="42"/>
    </ConfigSet>
  </Config>
</PathOfBuilding2>`;

test("Plugin manifests for Antigravity and Codex are valid JSON and consistent", () => {
  const antigravityManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.equal(antigravityManifest.name, "poe2-mcp");
  assert.equal(antigravityManifest.mcpServers, undefined);

  const antigravityMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "mcp_config.json"), "utf8")) as {
    mcpServers: { "poe2-mcp": { command: string; args: string[] } };
  };
  assert.equal(antigravityMcp.mcpServers["poe2-mcp"].command, "node");
  assert.deepEqual(antigravityMcp.mcpServers["poe2-mcp"].args, ["bundle/server.mjs"]);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "bundle", "server.mjs")), true);

  const codexPlugin = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".codex-plugin", "plugin.json"), "utf8")
  ) as {
    name?: string;
    author?: { name?: string };
    interface?: { category?: string };
    skills?: string;
    mcpServers?: string;
  };
  assert.equal(codexPlugin.name, "poe2-mcp");
  assert.equal(codexPlugin.author?.name, "SangBinSong");
  assert.equal(codexPlugin.interface?.category, "Entertainment");
  assert.equal(typeof codexPlugin.skills, "string");
  assert.equal(typeof codexPlugin.mcpServers, "string");
  assert.equal(fs.existsSync(path.resolve(REPO_ROOT, String(codexPlugin.skills), "poe2-advisor", "SKILL.md")), true);
  assert.equal(fs.existsSync(path.resolve(REPO_ROOT, String(codexPlugin.mcpServers))), true);

  const codexMcp = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".mcp.json"), "utf8")) as {
    mcpServers: {
      "poe2-mcp": { command: string; args: string[]; cwd?: string; env_vars?: string[] };
    };
  };
  assert.equal(codexMcp.mcpServers["poe2-mcp"].command, "node");
  assert.deepEqual(codexMcp.mcpServers["poe2-mcp"].args, ["bundle/server.mjs"]);
  assert.equal(codexMcp.mcpServers["poe2-mcp"].cwd, ".");
  assert.equal(codexMcp.mcpServers["poe2-mcp"].env_vars?.includes("LOCALAPPDATA"), true);

  const agyDetail = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "manifests", "antigravity-plugin.json"), "utf8")
  ) as Record<string, unknown>;
  const codexDetail = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "manifests", "codex-plugin.json"), "utf8")
  ) as Record<string, unknown>;
  assert.equal(agyDetail.name, "poe2-mcp");
  assert.equal(codexDetail.name, "poe2-mcp");
});

test("Gate 3 & 4 live stdio JSON-RPC E2E across all 5 MCP tools", async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "poe2-mcp-e2e-"));
  const engineJunctionPath = path.join(tempHome, "engine", "v0.28.0");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    cwd: REPO_ROOT,
    env: buildStringEnv({ POE2_MCP_HOME: tempHome })
  });
  const client = new Client({ name: "poe2-e2e-client", version: "0.1.0" });

  try {
    await client.connect(transport);

    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((t) => t.name).sort(),
      [
        "poe2_build_profile",
        "poe2_character",
        "poe2_engine",
        "poe2_get_build_summary",
        "poe2_import_pob",
        "poe2_simulate_change"
      ]
    );

    // poe2_engine checks before engine is installed
    const engStatus = parseToolJson(await client.callTool({ name: "poe2_engine", arguments: { action: "status" } }));
    assert.equal(engStatus.activeReady, false);

    const engDenied = await client.callTool({ name: "poe2_engine", arguments: { action: "install" } });
    assert.equal(engDenied.isError, true);
    assert.equal(parseToolJson(engDenied).errorCode, "ERR_USER_APPROVAL_REQUIRED");

    const engDiag = parseToolJson(await client.callTool({ name: "poe2_engine", arguments: { action: "diagnostics" } }));
    assert.ok(Array.isArray(engDiag.recentEvents));

    // poe2_character register / invalid URL / select
    const badUrl = await client.callTool({
      name: "poe2_character",
      arguments: {
        action: "register",
        label: "Bad",
        provider: "kakao",
        characterPageUrl: "file:///C:/Windows/System32/calc.exe"
      }
    });
    assert.equal(badUrl.isError, true);
    assert.equal(parseToolJson(badUrl).errorCode, "ERR_INVALID_URL");

    const reg1 = parseToolJson(
      await client.callTool({
        name: "poe2_character",
        arguments: {
          action: "register",
          label: "Fixture Duelist",
          provider: "kakao",
          characterPageUrl: "https://poe.ninja/poe2/builds/fixture-duelist",
          expectedClass: "Duelist"
        }
      })
    );
    const char1Id = String((reg1.character as { id: string }).id);

    const reg2 = parseToolJson(
      await client.callTool({
        name: "poe2_character",
        arguments: {
          action: "register",
          label: "Second Slot",
          provider: "kakao"
        }
      })
    );
    const char2Id = String((reg2.character as { id: string }).id);

    const sel = parseToolJson(
      await client.callTool({ name: "poe2_character", arguments: { action: "select", characterId: char1Id } })
    );
    assert.equal(sel.activeCharacterId, char1Id);

    // poe2_import_pob Tier 2 pending_confirmation & confirmHash promotion
    const lvl20Code = encodePob(CHAR_LVL20_XML);
    const pending = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", mode: "inline", code: lvl20Code }
      })
    );
    assert.equal(pending.status, "pending_confirmation");
    assert.equal(pending.class, "Duelist");
    assert.equal(pending.level, 20);
    assert.equal(typeof pending.pendingHash, "string");
    assert.ok(pending.diffSummary);

    const summaryBeforeConfirm = await client.callTool({
      name: "poe2_get_build_summary",
      arguments: { target: "character" }
    });
    assert.equal(summaryBeforeConfirm.isError, true);
    assert.equal(parseToolJson(summaryBeforeConfirm).errorCode, "ERR_NO_SNAPSHOT");

    const confirmed = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", confirmHash: String(pending.pendingHash) }
      })
    );
    assert.equal(confirmed.status, "updated");
    assert.equal(confirmed.identityStatus, "user-confirmed");
    assert.equal(confirmed.class, "Duelist");
    assert.equal(confirmed.level, 20);

    // Unchanged re-import
    const unchanged = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", mode: "inline", code: lvl20Code }
      })
    );
    assert.equal(unchanged.status, "unchanged");

    // PoE1 code hard rejection marks stale while keeping active snapshot
    const poe1Reject = await client.callTool({
      name: "poe2_import_pob",
      arguments: { target: "character", mode: "inline", code: encodePob(POE1_XML) }
    });
    assert.equal(poe1Reject.isError, true);
    assert.equal(parseToolJson(poe1Reject).errorCode, "ERR_WRONG_GAME_OR_CLASS");

    const staleSummary = parseToolJson(
      await client.callTool({
        name: "poe2_get_build_summary",
        arguments: { target: "character", sections: ["items", "skills", "passives", "config"] }
      })
    );
    assert.equal((staleSummary.freshness as { stale: boolean }).stale, true);
    assert.equal((staleSummary.freshness as { sourceUpdatedAt: null }).sourceUpdatedAt, null);

    // Upgrade to level 40 and confirm -> clears stale and reports levelDelta = 20
    const pending40 = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", mode: "inline", code: encodePob(CHAR_LVL40_XML) }
      })
    );
    assert.equal(pending40.status, "pending_confirmation");
    assert.equal((pending40.diffSummary as { levelDelta: number }).levelDelta, 20);

    const confirmed40 = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", confirmHash: String(pending40.pendingHash) }
      })
    );
    assert.equal(confirmed40.stale, false);
    assert.equal(confirmed40.level, 40);

    const charSummary = parseToolJson(
      await client.callTool({
        name: "poe2_get_build_summary",
        arguments: { target: "character", sections: ["items", "skills", "passives", "config"] }
      })
    );
    assert.equal((charSummary.freshness as { stale: boolean }).stale, false);
    assert.equal((charSummary.freshness as { sourceUpdatedAt: null }).sourceUpdatedAt, null);
    assert.equal((charSummary.skills as Array<{ activeGem: string }>)[0]?.activeGem, "Charged Slash");

    // Gate 3: attach web guide URL, confirm web_url_only summary error, then import guide PoB
    const guideUrl = "https://mobalytics.gg/poe-2/builds/cyclone-duelist-build-leveling-starter";
    const setGuideRes = parseToolJson(
      await client.callTool({
        name: "poe2_character",
        arguments: { action: "set_guide", guideUrl, guideVariant: "Act 1-3 Leveling" }
      })
    );
    assert.equal((setGuideRes.guide as { kind: string }).kind, "web_url_only");

    const guideNoSnap = await client.callTool({
      name: "poe2_get_build_summary",
      arguments: { target: "guide" }
    });
    assert.equal(guideNoSnap.isError, true);
    assert.equal(parseToolJson(guideNoSnap).errorCode, "ERR_NO_SNAPSHOT");

    const guideImported = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "guide", mode: "inline", code: encodePob(DUELIST_CYCLONE_GUIDE_XML) }
      })
    );
    assert.equal(guideImported.status, "updated");
    assert.equal(guideImported.class, "Duelist");
    assert.equal(guideImported.level, 40);

    const listAfterGuide = parseToolJson(await client.callTool({ name: "poe2_character", arguments: { action: "list" } }));
    const char1After = (listAfterGuide.characters as Array<{ id: string; guide?: { url: string; kind: string; snapshotHash?: string } }>).find(
      (c) => c.id === char1Id
    );
    assert.equal(char1After?.guide?.url, guideUrl);
    assert.equal(char1After?.guide?.kind, "pob_link");
    assert.equal(char1After?.guide?.snapshotHash, guideImported.contentHash);

    const guideSummary = parseToolJson(
      await client.callTool({
        name: "poe2_get_build_summary",
        arguments: { target: "guide", sections: ["items", "skills", "passives", "config"] }
      })
    );
    assert.equal(guideSummary.target, "guide");
    const guideSkill = (guideSummary.skills as Array<{ activeGem: string; supports: string[] }>)[0];
    assert.equal(guideSkill?.activeGem, "Cyclone");
    assert.deepEqual(guideSkill?.supports, ["Rapid Attacks I", "Brutality I"]);
    assert.deepEqual((guideSummary.config as { activeBuffs: string[]; enemyLevel: number }).activeBuffs, [
      "buffOnslaught"
    ]);
    assert.equal((guideSummary.config as { enemyLevel: number }).enemyLevel, 42);

    // Real PoB2 v0.28.0 dual-scenario simulation check (when engine dir is present)
    if (hasRealEngine()) {
      fs.mkdirSync(path.join(tempHome, "engine"), { recursive: true });
      fs.symlinkSync(REAL_ENGINE_DIR, engineJunctionPath, "junction");
      fs.writeFileSync(
        path.join(tempHome, "engine", "active.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            version: "v0.28.0",
            installedAt: new Date().toISOString(),
            subsetSha256: "e2e-junction",
            lastSelfTest: { passed: true, ranAt: new Date().toISOString(), missingNodeCount: 12 }
          },
          null,
          2
        )
      );

      const engReady = parseToolJson(await client.callTool({ name: "poe2_engine", arguments: { action: "status" } }));
      assert.equal(engReady.activeReady, true);

      const charCalc = parseToolJson(
        await client.callTool({
          name: "poe2_get_build_summary",
          arguments: { target: "character", sections: ["offense", "defense"] }
        })
      );
      assert.ok((charCalc.defense as { life: number }).life > 0);
      assert.ok((charCalc.offense as { totalDps: number }).totalDps > 0);

      const guideCalc = parseToolJson(
        await client.callTool({
          name: "poe2_get_build_summary",
          arguments: { target: "guide", sections: ["offense", "defense"] }
        })
      );
      assert.ok((guideCalc.defense as { life: number }).life > 0);
      assert.equal((guideCalc.offense as { mainSkill: string }).mainSkill, "Cyclone");
      assert.ok(
        (guideCalc.offense as { totalDps: number }).totalDps > (charCalc.offense as { totalDps: number }).totalDps
      );

      const simResp = parseToolJson(
        await client.callTool({
          name: "poe2_simulate_change",
          arguments: {
            compareGuide: true,
            changes: [
              { kind: "item_swap", candidateId: "guide_weapon", slot: "Weapon 1", source: { guideItemId: "10" } },
              { kind: "item_swap", candidateId: "guide_ring", slot: "Ring 1", source: { guideItemId: "11" } },
              {
                kind: "item_swap",
                candidateId: "unparsed_ring",
                slot: "Ring 2",
                source: {
                  rawItemText: "Rarity: RARE\nWeird Ring\nIron Ring\nImplicits: 0\nGain 1% Cosmic Banana per 1000 Cheese"
                }
              }
            ]
          }
        })
      );

      const simResults = simResp.results as Array<{
        candidateId: string;
        error?: string;
        currentConfigDelta?: { lifeDelta: number; totalDpsDelta: number; resistanceDeltas: Record<string, number> };
        guideAlignedConfigDelta?: {
          delta: { lifeDelta: number; totalDpsDelta: number };
          unmetPrerequisites: string[];
        };
        unparsedModLines: string[];
        warnings: string[];
      }>;
      assert.equal(simResults.length, 3);

      const weaponRes = simResults.find((r) => r.candidateId === "guide_weapon")!;
      assert.equal(weaponRes.error, undefined);
      assert.ok(weaponRes.currentConfigDelta);
      assert.ok(weaponRes.guideAlignedConfigDelta);
      assert.notEqual(
        weaponRes.currentConfigDelta.totalDpsDelta,
        weaponRes.guideAlignedConfigDelta.delta.totalDpsDelta,
        "Expected distinct current vs guide-aligned DPS deltas when skills/buffs diverge"
      );
      const prereqs = weaponRes.guideAlignedConfigDelta.unmetPrerequisites;
      assert.ok(prereqs.includes("buffOnslaught"));
      assert.ok(prereqs.includes("skill:Cyclone"));
      assert.ok(prereqs.includes("gem:Rapid Attacks I"));
      assert.ok(prereqs.includes("gem:Brutality I"));

      const ringRes = simResults.find((r) => r.candidateId === "guide_ring")!;
      assert.equal(ringRes.error, undefined);
      assert.equal(ringRes.currentConfigDelta?.lifeDelta, 50);
      assert.equal(ringRes.currentConfigDelta?.resistanceDeltas.fire, 30);

      const unparsedRes = simResults.find((r) => r.candidateId === "unparsed_ring")!;
      assert.equal(unparsedRes.error, undefined);
      assert.ok(unparsedRes.unparsedModLines.some((l) => l.includes("Cosmic Banana")));
      assert.ok(unparsedRes.warnings.some((w) => w.includes("unparsed")));
    }

    // Cleanup via MCP tools
    const unlinkedGuide = parseToolJson(
      await client.callTool({ name: "poe2_character", arguments: { action: "unlink_guide" } })
    );
    assert.equal(unlinkedGuide.removed, true);

    const unlinkedChar1 = parseToolJson(
      await client.callTool({ name: "poe2_character", arguments: { action: "unlink", characterId: char1Id } })
    );
    assert.equal(unlinkedChar1.removed, true);
    assert.equal(unlinkedChar1.activeCharacterId, char2Id);
    assert.equal(fs.existsSync(path.join(tempHome, "snapshots", char1Id)), false);
  } finally {
    await client.close();
    try {
      if (fs.existsSync(engineJunctionPath)) {
        fs.unlinkSync(engineJunctionPath);
      }
    } catch {
      // ignore if junction was never created
    }
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

const WAVE3_CHAR_XML = `<PathOfBuilding2>
  <Build level="72" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1" characterName="Wave3Hero" league="Standard"/>
  <Tree activeSpec="1">
    <Spec title="Mapping Tree" treeVersion="1_0" nodes="101,102"/>
    <Spec title="Bossing Tree" treeVersion="1_0" nodes="101,102,301"/>
  </Tree>
  <Items activeItemSet="1">
    <Item id="1">Rarity: RARE
Mapping Blade
Shortsword
Item Level: 75
Implicits: 0
80% increased Physical Damage
    </Item>
    <Item id="2">Rarity: RARE
Bossing Blade
Shortsword
Item Level: 78
Implicits: 0
120% increased Physical Damage
+20 to Strength
    </Item>
    <ItemSet id="1" title="Mapping">
      <Slot name="Weapon 1" itemId="1"/>
    </ItemSet>
    <ItemSet id="2" title="Bossing">
      <Slot name="Weapon 1" itemId="2"/>
    </ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1" title="Clear">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1">
        <Gem nameSpec="Cyclone" level="18" quality="20" enabled="true"/>
        <Gem nameSpec="Rapid Attacks I" level="18" quality="0" enabled="true"/>
      </Skill>
      <Skill enabled="true" slot="Body Armour" mainActiveSkill="1">
        <Gem nameSpec="Leap Slam" level="12" quality="0" enabled="true"/>
      </Skill>
    </SkillSet>
    <SkillSet id="2" title="Single Target">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1">
        <Gem nameSpec="Heavy Strike" level="20" quality="20" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config activeConfigSet="1">
    <ConfigSet id="1" title="Default">
      <Input name="buffOnslaught" boolean="true"/>
    </ConfigSet>
  </Config>
</PathOfBuilding2>`;

const WAVE3_GUIDE_XML = `<PathOfBuilding2>
  <Build level="90" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1">
    <Spec title="Endgame" treeVersion="1_0" nodes="101,102,201,202"/>
  </Tree>
  <Items activeItemSet="1">
    <ItemSet id="1" title="Default"/>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1" title="Default">
      <Skill enabled="true" slot="Weapon 1" mainActiveSkill="1">
        <Gem nameSpec="Cyclone" level="20" quality="20" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config activeConfigSet="1"/>
</PathOfBuilding2>`;

test("Wave 3 E2E: structured summary, presets, guide passives, stage, working patch, and simulate schemas", async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "poe2-mcp-w3-e2e-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    cwd: REPO_ROOT,
    env: buildStringEnv({ POE2_MCP_HOME: tempHome })
  });
  const client = new Client({ name: "poe2-w3-e2e-client", version: "0.1.0" });

  try {
    await client.connect(transport);

    const reg = parseToolJson(
      await client.callTool({
        name: "poe2_character",
        arguments: {
          action: "register",
          label: "Wave3 Duelist",
          provider: "kakao",
          expectedClass: "Duelist"
        }
      })
    );
    const charId = String((reg.character as { id: string }).id);

    const imported = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", characterId: charId, mode: "inline", code: encodePob(WAVE3_CHAR_XML) }
      })
    );
    assert.equal(imported.status, "updated");

    // Structured item metadata and presets listing
    const itemSummary = parseToolJson(
      await client.callTool({
        name: "poe2_get_build_summary",
        arguments: { target: "character", sections: ["items"] }
      })
    );
    const weapon1 = (itemSummary.items as Record<string, { itemId?: string; rarity?: string; mods?: string[]; name?: string }>)["Weapon 1"];
    assert.equal(weapon1?.itemId, "1");
    assert.equal(weapon1?.rarity, "RARE");
    assert.deepEqual(weapon1?.mods, ["80% increased Physical Damage"]);
    assert.deepEqual(itemSummary.presets, {
      itemSets: [
        { id: "1", title: "Mapping" },
        { id: "2", title: "Bossing" }
      ],
      skillSets: [
        { id: "1", title: "Clear" },
        { id: "2", title: "Single Target" }
      ],
      specs: [
        { index: 1, title: "Mapping Tree", treeVersion: "1_0" },
        { index: 2, title: "Bossing Tree", treeVersion: "1_0" }
      ]
    });

    // Skills metadata: activeGemLevel and isMainSkill
    const skillSummary = parseToolJson(
      await client.callTool({
        name: "poe2_get_build_summary",
        arguments: { target: "character", sections: ["skills"] }
      })
    );
    const skills = skillSummary.skills as Array<{ activeGem: string; activeGemLevel?: number; isMainSkill?: boolean }>;
    assert.equal(skills.length, 2);
    assert.equal(skills[0]?.activeGem, "Cyclone");
    assert.equal(skills[0]?.activeGemLevel, 18);
    assert.equal(skills[0]?.isMainSkill, true);
    assert.equal(skills[1]?.activeGem, "Leap Slam");
    assert.equal(skills[1]?.activeGemLevel, 12);
    assert.equal(skills[1]?.isMainSkill, false);

    // Passives without engine must NOT throw ERR_ENGINE_NOT_READY
    const passiveSummary = await client.callTool({
      name: "poe2_get_build_summary",
      arguments: { target: "character", sections: ["passives"] }
    });
    assert.notEqual(passiveSummary.isError, true);
    const passiveJson = parseToolJson(passiveSummary);
    assert.equal((passiveJson.passives as { allocatedCount: number }).allocatedCount, 2);
    assert.deepEqual((passiveJson.passives as { allocatedNodeIds: number[] }).allocatedNodeIds, [101, 102]);
    assert.deepEqual((passiveJson.passives as { keystones: string[] }).keystones, []);
    assert.deepEqual((passiveJson.passives as { ascendancyNodes: string[] }).ascendancyNodes, []);
    assert.ok((passiveJson.missingFields as string[]).includes("passive_node_names_require_engine"));

    // Preset selection (itemSetId, skillSetId, specIndex)
    const presetSummary = parseToolJson(
      await client.callTool({
        name: "poe2_get_build_summary",
        arguments: {
          target: "character",
          sections: ["items", "skills", "passives"],
          itemSetId: "2",
          skillSetId: "2",
          specIndex: 2
        }
      })
    );
    const presetWeapon = (presetSummary.items as Record<string, { itemId?: string; name?: string; rarity?: string; mods?: string[] }>)["Weapon 1"];
    assert.equal(presetWeapon?.itemId, "2");
    assert.equal(presetWeapon?.name, "Bossing Blade");
    assert.equal(presetWeapon?.rarity, "RARE");
    assert.ok(presetWeapon?.mods?.includes("120% increased Physical Damage"));
    const presetSkills = presetSummary.skills as Array<{ activeGem: string; activeGemLevel?: number; isMainSkill?: boolean }>;
    assert.equal(presetSkills[0]?.activeGem, "Heavy Strike");
    assert.equal(presetSkills[0]?.activeGemLevel, 20);
    assert.equal(presetSkills[0]?.isMainSkill, true);
    assert.deepEqual((presetSummary.passives as { allocatedNodeIds: number[] }).allocatedNodeIds, [101, 102, 301]);

    // Attach guide + import guide PoB, then compareGuidePassives
    await client.callTool({
      name: "poe2_character",
      arguments: {
        action: "set_guide",
        characterId: charId,
        guideUrl: "https://mobalytics.gg/poe-2/builds/wave3-duelist"
      }
    });
    const guideImported = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "guide", characterId: charId, mode: "inline", code: encodePob(WAVE3_GUIDE_XML) }
      })
    );
    assert.equal(guideImported.status, "updated");

    const comparePassives = parseToolJson(
      await client.callTool({
        name: "poe2_get_build_summary",
        arguments: { target: "character", sections: ["passives"], compareGuidePassives: true }
      })
    );
    assert.deepEqual(
      (comparePassives.passives as { missingFromGuideNodeIds: number[] }).missingFromGuideNodeIds,
      [201, 202]
    );

    // set_guide_stage persists lastConfirmedStage
    const setStageRes = parseToolJson(
      await client.callTool({
        name: "poe2_character",
        arguments: { action: "set_guide_stage", characterId: charId, stage: "Early Maps" }
      })
    );
    assert.equal((setStageRes.guide as { lastConfirmedStage?: string }).lastConfirmedStage, "Early Maps");

    const listAfterStage = parseToolJson(
      await client.callTool({ name: "poe2_character", arguments: { action: "list" } })
    );
    const persistedChar = (
      listAfterStage.characters as Array<{ id: string; guide?: { lastConfirmedStage?: string } }>
    ).find((c) => c.id === charId);
    assert.equal(persistedChar?.guide?.lastConfirmedStage, "Early Maps");

    // clear_working_patch returns { cleared: true, characterId }
    const clearPatchRes = parseToolJson(
      await client.callTool({
        name: "poe2_character",
        arguments: { action: "clear_working_patch", characterId: charId }
      })
    );
    assert.equal(clearPatchRes.cleared, true);
    assert.equal(clearPatchRes.characterId, charId);

    // poe2_simulate_change Zod schema accepts skill_change, config_change, composite, and clipboard source
    const simSchemaCheck = await client.callTool({
      name: "poe2_simulate_change",
      arguments: {
        characterId: charId,
        useWorkingPatch: true,
        applyAsWorkingPatch: false,
        changes: [
          {
            kind: "skill_change",
            candidateId: "add_support",
            socketGroupIndex: 1,
            setMainSocketGroup: 1,
            addSupports: [{ nameSpec: "Brutality I", level: 20, quality: 0 }],
            removeSupports: ["Rapid Attacks I"],
            replaceGem: { from: "Cyclone", to: "Leap Slam", level: 18, quality: 10 }
          },
          {
            kind: "config_change",
            candidateId: "toggle_buff",
            inputs: [
              { name: "buffOnslaught", boolean: false },
              { name: "enemyLevel", number: 82 },
              { name: "enemyIsBoss", string: "Pinnacle" }
            ]
          },
          {
            kind: "item_swap",
            candidateId: "clip_swap",
            slot: "Ring 1",
            source: { clipboard: true }
          },
          {
            kind: "composite",
            candidateId: "combo_change",
            steps: [
              {
                kind: "item_swap",
                candidateId: "combo_item",
                slot: "Ring 2",
                source: { clipboard: true }
              },
              {
                kind: "config_change",
                candidateId: "combo_cfg",
                inputs: [{ name: "buffOnslaught", boolean: true }]
              }
            ]
          }
        ]
      }
    });
    assert.equal(simSchemaCheck.isError, true);
    assert.equal(parseToolJson(simSchemaCheck).errorCode, "ERR_ENGINE_NOT_READY");
  } finally {
    await client.close();
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test("Build profile context gate, 24h freshness, transition lifecycle, and drift warning E2E", async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "poe2-mcp-bp-e2e-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    cwd: REPO_ROOT,
    env: buildStringEnv({ POE2_MCP_HOME: tempHome })
  });
  const client = new Client({ name: "poe2-bp-e2e-client", version: "0.2.0" });

  try {
    await client.connect(transport);

    // 1. No active character yet
    const emptyCtx = parseToolJson(
      await client.callTool({ name: "poe2_build_profile", arguments: { action: "get_context" } })
    );
    assert.equal(emptyCtx.activeCharacterId, null);
    assert.equal(emptyCtx.needsProfileSetup, true);
    assert.equal(emptyCtx.hasSnapshot, false);
    assert.equal(emptyCtx.evidenceMode, "guide_text_only");

    // 2. Register character with no profile and no snapshot
    const reg = parseToolJson(
      await client.callTool({
        name: "poe2_character",
        arguments: { action: "register", label: "Gate Duelist", provider: "kakao" }
      })
    );
    const charId = String((reg.character as { id: string }).id);

    const noSnapCtx = parseToolJson(
      await client.callTool({ name: "poe2_build_profile", arguments: { action: "get_context" } })
    );
    assert.equal(noSnapCtx.activeCharacterId, charId);
    assert.equal(noSnapCtx.needsProfileSetup, true);
    assert.equal(noSnapCtx.hasSnapshot, false);
    assert.equal(noSnapCtx.evidenceMode, "guide_text_only");

    // 3. Import PoB snapshot with no profile -> confirm pending -> inferredFromSnapshot populated & pob_calculated
    const imported = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", mode: "inline", code: encodePob(CHAR_LVL20_XML) }
      })
    );
    assert.equal(imported.status, "pending_confirmation");
    const confirmedImport = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", confirmHash: String(imported.pendingHash) }
      })
    );
    assert.equal(confirmedImport.status, "updated");

    const inferredCtx = parseToolJson(
      await client.callTool({ name: "poe2_build_profile", arguments: { action: "get_context" } })
    );
    assert.equal(inferredCtx.needsProfileSetup, true);
    assert.equal(inferredCtx.hasSnapshot, true);
    assert.equal(inferredCtx.evidenceMode, "pob_calculated");
    assert.deepEqual(inferredCtx.inferredFromSnapshot, {
      class: "Duelist",
      level: 20,
      mainSkill: "Charged Slash"
    });

    // 4. Set profile -> fresh; mark_checked(failed) -> error recorded & checkRecentlyFailed = true
    const setRes = parseToolJson(
      await client.callTool({
        name: "poe2_build_profile",
        arguments: {
          action: "set",
          profile: {
            buildName: "Charged Slash Starter",
            sourceKind: "web_guide",
            class: "Duelist",
            mainSkill: "Charged Slash",
            guideUrl: "https://mobalytics.gg/poe-2/builds/charged-slash",
            coreLogic: { summary: "Fast melee starter" }
          }
        }
      })
    );
    assert.equal((setRes.buildProfile as { buildName: string }).buildName, "Charged Slash Starter");

    const freshCtx = parseToolJson(
      await client.callTool({ name: "poe2_build_profile", arguments: { action: "get_context" } })
    );
    assert.equal(freshCtx.needsProfileSetup, false);
    assert.equal(freshCtx.profileStale, false);
    assert.equal(freshCtx.hasTransitionTarget, false);

    const failCheck = parseToolJson(
      await client.callTool({
        name: "poe2_build_profile",
        arguments: { action: "mark_checked", status: "failed", error: "Cloudflare challenge" }
      })
    );
    assert.equal((failCheck.buildProfile as { lastCheckError: string }).lastCheckError, "Cloudflare challenge");

    const afterFailCtx = parseToolJson(
      await client.callTool({ name: "poe2_build_profile", arguments: { action: "get_context" } })
    );
    assert.equal(afterFailCtx.checkRecentlyFailed, true);

    // 5. Transition lifecycle: set_transition -> mixed -> commit_transition
    await client.callTool({
      name: "poe2_build_profile",
      arguments: {
        action: "set_transition",
        status: "evaluating",
        target: {
          buildName: "Cyclone Endgame",
          sourceKind: "web_guide",
          class: "Duelist",
          mainSkill: "Cyclone",
          guideUrl: "https://mobalytics.gg/poe-2/builds/cyclone-duelist-build-leveling-starter",
          coreLogic: { summary: "Channeling Cyclone with Onslaught", minLevel: 40 }
        }
      }
    });

    const transCtx = parseToolJson(
      await client.callTool({ name: "poe2_build_profile", arguments: { action: "get_context" } })
    );
    assert.equal(transCtx.hasTransitionTarget, true);
    assert.equal(transCtx.evidenceMode, "mixed");

    const committed = parseToolJson(
      await client.callTool({ name: "poe2_build_profile", arguments: { action: "commit_transition" } })
    );
    assert.equal(committed.transitionCleared, true);
    assert.equal((committed.buildProfile as { buildName: string }).buildName, "Cyclone Endgame");

    const afterCommitCtx = parseToolJson(
      await client.callTool({ name: "poe2_build_profile", arguments: { action: "get_context" } })
    );
    assert.equal(afterCommitCtx.hasTransitionTarget, false);
    assert.equal(afterCommitCtx.evidenceMode, "pob_calculated");
    assert.equal((afterCommitCtx.buildProfile as { mainSkill: string }).mainSkill, "Cyclone");

    // 6. Drift warning on import confirmHash when snapshot mainSkill differs from buildProfile ("Cyclone" vs "Charged Slash")
    const driftPending = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", mode: "inline", code: encodePob(CHAR_LVL40_XML) }
      })
    );
    assert.equal(driftPending.status, "pending_confirmation");
    const driftImport = parseToolJson(
      await client.callTool({
        name: "poe2_import_pob",
        arguments: { target: "character", confirmHash: String(driftPending.pendingHash) }
      })
    );
    assert.equal(driftImport.status, "updated");
    assert.equal(typeof driftImport.profileDriftWarning, "string");
    assert.ok((driftImport.profileDriftWarning as string).includes("mainSkill"));

    // 7. 1-minute poe.ninja refresh cooldown via record_refresh
    const firstRefresh = parseToolJson(
      await client.callTool({ name: "poe2_character", arguments: { action: "record_refresh" } })
    );
    assert.equal(firstRefresh.allowed, true);
    assert.equal(firstRefresh.cooldownSeconds, 60);
    assert.equal(typeof firstRefresh.lastRefreshAt, "string");

    const secondRefresh = await client.callTool({
      name: "poe2_character",
      arguments: { action: "record_refresh" }
    });
    assert.equal(secondRefresh.isError, true);
    assert.equal(parseToolJson(secondRefresh).errorCode, "ERR_REFRESH_COOLDOWN");
  } finally {
    await client.close();
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test("Standalone bundle/server.mjs runs without node_modules and serves all 6 MCP tools", async () => {
  const bundleSrc = path.join(REPO_ROOT, "bundle", "server.mjs");
  assert.equal(fs.existsSync(bundleSrc), true, "bundle/server.mjs must exist");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "poe2-mcp-bundle-"));
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "poe2-mcp-bundle-home-"));
  const copiedBundle = path.join(tempDir, "server.mjs");
  fs.copyFileSync(bundleSrc, copiedBundle);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [copiedBundle],
    cwd: tempDir,
    env: buildStringEnv({ POE2_MCP_HOME: tempHome })
  });
  const client = new Client({ name: "poe2-bundle-smoke", version: "0.3.1" });

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((t) => t.name).sort(),
      [
        "poe2_build_profile",
        "poe2_character",
        "poe2_engine",
        "poe2_get_build_summary",
        "poe2_import_pob",
        "poe2_simulate_change"
      ]
    );
  } finally {
    await client.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});
