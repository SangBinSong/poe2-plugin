import assert from "node:assert/strict";
import test from "node:test";
import zlib from "node:zlib";
import {
  canonicalizeXml,
  computeInMemoryDiff,
  decodeBase64Url,
  decodePobCode,
  inflateBounded,
  MAX_DECOMPRESSED_BYTES,
  MAX_RAW_POB_BYTES,
  parseAndValidatePobXml,
  parseItemText,
  sha256Hex
} from "../src/pob-codec.js";
import { Poe2McpError } from "../src/types.js";

function encodePob(xml: string): string {
  const compressed = zlib.deflateSync(Buffer.from(xml, "utf8"));
  return compressed.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const SAMPLE_POE2_XML = `<PathOfBuilding2>
  <Build level="6" targetVersion="0_1" className="Duelist" ascendClassName="None" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="1_0" nodes="1,2,3,4,5,6"/></Tree>
  <Items activeItemSet="1">
    <Item id="1">Rarity: NORMAL
Iron Ring
Unique ID: test1
Implicits: 0
+50 to maximum Life
    </Item>
    <ItemSet id="1">
      <Slot name="Ring 1" itemId="1"/>
    </ItemSet>
  </Items>
  <Skills><SkillSet id="1"/></Skills>
  <Config/>
</PathOfBuilding2>`;

test("decodeBase64Url rejects oversized input (> 512 KB)", () => {
  const oversized = "A".repeat(MAX_RAW_POB_BYTES + 1);
  assert.throws(
    () => decodeBase64Url(oversized),
    (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INPUT_TOO_LARGE"
  );
});

test("decodeBase64Url rejects invalid base64url characters", () => {
  assert.throws(
    () => decodeBase64Url("not!valid@base64"),
    (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_ENCODING"
  );
});

test("inflateBounded aborts decompression bombs (> 4 MB)", async () => {
  const bombXml = `<PathOfBuilding2>${"X".repeat(MAX_DECOMPRESSED_BYTES + 10000)}</PathOfBuilding2>`;
  const compressed = zlib.deflateSync(Buffer.from(bombXml, "utf8"));
  await assert.rejects(
    () => inflateBounded(compressed),
    (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_DECOMPRESSION_LIMIT"
  );
});

test("parseAndValidatePobXml rejects DOCTYPE/XXE and PoE1 XML", () => {
  const xxe = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///c:/windows/win.ini">]><PathOfBuilding2>&xxe;</PathOfBuilding2>`;
  assert.throws(
    () => parseAndValidatePobXml(xxe),
    (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_INVALID_XML"
  );

  const poe1 = `<PathOfBuilding><Build level="10" className="Ranger"/></PathOfBuilding>`;
  assert.throws(
    () => parseAndValidatePobXml(poe1),
    (err: unknown) => err instanceof Poe2McpError && err.envelope.errorCode === "ERR_WRONG_GAME_OR_CLASS"
  );
});

test("canonicalizeXml produces identical SHA-256 across CRLF and LF", () => {
  const crlf = Buffer.from(`  ${SAMPLE_POE2_XML.replace(/\n/g, "\r\n")}  `, "utf8");
  const lf = Buffer.from(SAMPLE_POE2_XML, "utf8");
  assert.equal(sha256Hex(canonicalizeXml(crlf)), sha256Hex(canonicalizeXml(lf)));
});

test("decodePobCode parses valid PoE2 XML and computes in-memory diff", async () => {
  const code = encodePob(SAMPLE_POE2_XML);
  const parsed = await decodePobCode(code, { className: "Duelist" });
  assert.equal(parsed.className, "Duelist");
  assert.equal(parsed.level, 6);
  assert.equal(parsed.allocatedNodesCount, 6);
  assert.equal(parsed.identityStatus, "unconfirmed");
  assert.ok(parsed.missingFields.includes("characterName"));
  assert.ok(parsed.missingFields.includes("league"));

  const upgradedXml = SAMPLE_POE2_XML.replace('level="6"', 'level="7"').replace(
    "+50 to maximum Life",
    "+70 to maximum Life"
  );
  const next = await decodePobCode(encodePob(upgradedXml), { className: "Duelist" });
  const diff = computeInMemoryDiff(parsed, next);
  assert.equal(diff.levelDelta, 1);
  assert.deepEqual(diff.changedSlots, ["Ring 1"]);
});

test("parseItemText handles NORMAL/MAGIC vs RARE items, metadata filtering, runes, and implicits", () => {
  const normalRing = parseItemText(
    `Rarity: NORMAL
Iron Ring
Unique ID: test1
Item Level: 12
Quality: 15
Sockets: R-G
Implicits: 1
Adds 1 to 4 Physical Damage to Attacks
+50 to maximum Life`,
    "42"
  );
  assert.equal(normalRing.itemId, "42");
  assert.equal(normalRing.rarity, "NORMAL");
  assert.equal(normalRing.name, "Iron Ring");
  assert.equal(normalRing.baseType, "Iron Ring");
  assert.equal(normalRing.itemLevel, 12);
  assert.equal(normalRing.quality, 15);
  assert.equal(normalRing.sockets, "R-G");
  assert.deepEqual(normalRing.implicits, ["Adds 1 to 4 Physical Damage to Attacks"]);
  assert.deepEqual(normalRing.mods, ["+50 to maximum Life"]);

  const magicFlask = parseItemText(
    `Rarity: MAGIC
Seething Divine Life Flask of Staunching
Item Level: 60
Quality: +20%
Implicits: 0
60% increased Life Recovered`
  );
  assert.equal(magicFlask.rarity, "MAGIC");
  assert.equal(magicFlask.name, "Seething Divine Life Flask of Staunching");
  assert.equal(magicFlask.baseType, "Seething Divine Life Flask of Staunching");
  assert.equal(magicFlask.itemLevel, 60);
  assert.equal(magicFlask.quality, 20);
  assert.deepEqual(magicFlask.mods, ["60% increased Life Recovered"]);

  const rareArmour = parseItemText(
    `Rarity: RARE
Grim Shell
Expert Waxed Jacket
Unique ID: deadbeef
Item Level: 82
Quality: +20%
Sockets: S S
LevelReq: 75
Armour: 450
Evasion: 900
Energy Shield: 120
Physical Damage: 10-20
Elemental Damage: 5-15
Critical Hit Chance: 8.50%
Attacks per Second: 1.40
Weapon Range: 1.2
Crafted: true
Prefix: TestPrefix
Suffix: TestSuffix
Variant: 1
Selected Variant: 1
League: Standard
Radius: Small
Limited to: 1
Rune: Iron Rune
Soul Core: Soul Core of Azcapa
Implicits: 1
+10% to all Elemental Resistances
+110 to maximum Life
+42% to Fire Resistance`,
    "7"
  );
  assert.equal(rareArmour.itemId, "7");
  assert.equal(rareArmour.rarity, "RARE");
  assert.equal(rareArmour.name, "Grim Shell");
  assert.equal(rareArmour.baseType, "Expert Waxed Jacket");
  assert.equal(rareArmour.itemLevel, 82);
  assert.equal(rareArmour.quality, 20);
  assert.equal(rareArmour.sockets, "S S");
  assert.deepEqual(rareArmour.runes, ["Iron Rune", "Soul Core of Azcapa"]);
  assert.deepEqual(rareArmour.implicits, ["+10% to all Elemental Resistances"]);
  assert.deepEqual(rareArmour.mods, ["+110 to maximum Life", "+42% to Fire Resistance"]);
});

test("parseAndValidatePobXml extracts rich skill metadata and mainSocketGroup", () => {
  const xml = `<PathOfBuilding2>
  <Build level="80" className="Witch" ascendClassName="Stormweaver" mainSocketGroup="2"/>
  <Tree activeSpec="1"><Spec treeVersion="0_1" nodes="10, 20, , bad, 30"/></Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill slot="Body Armour" enabled="true">
        <Gem nameSpec="Frostbolt" level="18" quality="10" enabled="true"/>
        <Gem nameSpec="Scattershot" level="1" quality="0" enabled="true"/>
      </Skill>
      <Skill slot="Weapon 1" enabled="true">
        <Gem nameSpec="Spark" level="20" quality="20" enabled="true"/>
        <Gem nameSpec="Arcane Tempo" level="1" quality="15" enabled="true"/>
        <Gem nameSpec="Controlled Destruction" level="1" enabled="false"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config/>
</PathOfBuilding2>`;

  const parsed = parseAndValidatePobXml(xml);
  assert.deepEqual(parsed.allocatedNodeIds, [10, 20, 30]);
  assert.equal(parsed.allocatedNodesCount, 3);
  assert.equal(parsed.treeVersion, "0_1");
  assert.equal(parsed.skills.length, 2);

  assert.equal(parsed.skills[0].activeGem, "Frostbolt");
  assert.equal(parsed.skills[0].activeGemLevel, 18);
  assert.equal(parsed.skills[0].activeGemQuality, 10);
  assert.equal(parsed.skills[0].isMainSkill, false);
  assert.deepEqual(parsed.skills[0].supports, ["Scattershot"]);
  assert.deepEqual(parsed.skills[0].supportDetails, [
    { name: "Scattershot", level: 1, quality: 0, enabled: true }
  ]);

  assert.equal(parsed.skills[1].activeGem, "Spark");
  assert.equal(parsed.skills[1].activeGemLevel, 20);
  assert.equal(parsed.skills[1].activeGemQuality, 20);
  assert.equal(parsed.skills[1].isMainSkill, true);
  assert.deepEqual(parsed.skills[1].supports, ["Arcane Tempo", "Controlled Destruction"]);
  assert.deepEqual(parsed.skills[1].supportDetails, [
    { name: "Arcane Tempo", level: 1, quality: 15, enabled: true },
    { name: "Controlled Destruction", level: 1, enabled: false }
  ]);
});

test("computeInMemoryDiff detects gem swaps, level changes, and toggles with unchanged group count", () => {
  const makeXml = (gem1: string, level1: number, enabled2: string, support2: string) => `<PathOfBuilding2>
  <Build level="50" className="Monk" mainSocketGroup="1"/>
  <Tree activeSpec="1"><Spec treeVersion="0_1" nodes="1,2,3"/></Tree>
  <Items activeItemSet="1"><ItemSet id="1"/></Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1">
      <Skill slot="Weapon 1" enabled="true">
        <Gem nameSpec="${gem1}" level="${level1}" quality="20" enabled="true"/>
        <Gem nameSpec="Martial Tempo" level="1" enabled="true"/>
      </Skill>
      <Skill slot="Helmet" enabled="${enabled2}">
        <Gem nameSpec="Ice Strike" level="15" enabled="true"/>
        <Gem nameSpec="${support2}" level="1" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config/>
</PathOfBuilding2>`;

  const base = parseAndValidatePobXml(makeXml("Tempest Flurry", 19, "true", "Primal Armament"));
  const same = parseAndValidatePobXml(makeXml("Tempest Flurry", 19, "true", "Primal Armament"));
  assert.equal(computeInMemoryDiff(base, same).gemChangesCount, 0);

  const levelChanged = parseAndValidatePobXml(makeXml("Tempest Flurry", 20, "true", "Primal Armament"));
  assert.equal(computeInMemoryDiff(base, levelChanged).gemChangesCount, 1);

  const bothChanged = parseAndValidatePobXml(makeXml("Falling Thunder", 19, "true", "Rage"));
  assert.equal(computeInMemoryDiff(base, bothChanged).gemChangesCount, 2);

  const toggledOff = parseAndValidatePobXml(makeXml("Tempest Flurry", 19, "false", "Primal Armament"));
  assert.equal(computeInMemoryDiff(base, toggledOff).gemChangesCount, 1);
});

test("parseAndValidatePobXml and decodePobCode list availablePresets and honor PresetSelection", async () => {
  const xml = `<PathOfBuilding2>
  <Build level="90" className="Ranger" ascendClassName="Deadeye" mainSocketGroup="1"/>
  <Tree activeSpec="1">
    <Spec title="Leveling" treeVersion="0_1" nodes="1,2"/>
    <Spec title="Endgame" treeVersion="0_2" nodes="10,20,30,40"/>
  </Tree>
  <Items activeItemSet="1">
    <Item id="101">Rarity: NORMAL
Iron Ring
Implicits: 0
+10 to maximum Life</Item>
    <Item id="202">Rarity: RARE
Doom Band
Ruby Ring
Item Level: 80
Implicits: 1
+25% to Fire Resistance
+80 to maximum Life</Item>
    <ItemSet id="1" title="Early Gear">
      <Slot name="Ring 1" itemId="101"/>
    </ItemSet>
    <ItemSet id="2" title="Mapping Gear">
      <Slot name="Ring 1" itemId="202"/>
    </ItemSet>
  </Items>
  <Skills activeSkillSet="1">
    <SkillSet id="1" title="Act Setup">
      <Skill slot="Weapon 1" enabled="true">
        <Gem nameSpec="Lightning Arrow" level="10" enabled="true"/>
      </Skill>
    </SkillSet>
    <SkillSet id="2" title="Boss Setup">
      <Skill slot="Weapon 1" enabled="true">
        <Gem nameSpec="Lightning Rod" level="20" quality="20" enabled="true"/>
      </Skill>
    </SkillSet>
  </Skills>
  <Config/>
</PathOfBuilding2>`;

  const defaultParsed = parseAndValidatePobXml(xml);
  assert.deepEqual(defaultParsed.availablePresets, {
    itemSets: [
      { id: "1", title: "Early Gear" },
      { id: "2", title: "Mapping Gear" }
    ],
    skillSets: [
      { id: "1", title: "Act Setup" },
      { id: "2", title: "Boss Setup" }
    ],
    specs: [
      { index: 1, title: "Leveling", treeVersion: "0_1" },
      { index: 2, title: "Endgame", treeVersion: "0_2" }
    ]
  });
  assert.equal(defaultParsed.itemsBySlot["Ring 1"].itemId, "101");
  assert.equal(defaultParsed.skills[0].activeGem, "Lightning Arrow");
  assert.deepEqual(defaultParsed.allocatedNodeIds, [1, 2]);
  assert.equal(defaultParsed.treeVersion, "0_1");

  const preset = { itemSetId: "2", skillSetId: "2", specIndex: 2 };
  const selected = parseAndValidatePobXml(xml, undefined, preset);
  assert.equal(selected.itemsBySlot["Ring 1"].itemId, "202");
  assert.equal(selected.itemsBySlot["Ring 1"].name, "Doom Band");
  assert.equal(selected.skills[0].activeGem, "Lightning Rod");
  assert.equal(selected.skills[0].activeGemLevel, 20);
  assert.deepEqual(selected.allocatedNodeIds, [10, 20, 30, 40]);
  assert.equal(selected.allocatedNodesCount, 4);
  assert.equal(selected.treeVersion, "0_2");

  const decoded = await decodePobCode(encodePob(xml), { className: "Ranger" }, preset);
  assert.equal(decoded.itemsBySlot["Ring 1"].itemId, "202");
  assert.equal(decoded.skills[0].activeGem, "Lightning Rod");
  assert.deepEqual(decoded.allocatedNodeIds, [10, 20, 30, 40]);
  assert.equal(decoded.treeVersion, "0_2");
});
