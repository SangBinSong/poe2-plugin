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
