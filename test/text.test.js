import assert from "node:assert/strict";
import { test } from "node:test";
import { MESSAGE_CAP, cutBytes, layoutMessage } from "../src/text.js";

const size = (text) => Buffer.byteLength(text, "utf8");

test("texts are cut by bytes, never inside a character", () => {
  assert.equal(cutBytes("short", 10), "short");
  assert.equal(cutBytes("abcdefghij", 8), "abcde…");
  assert.equal(size(cutBytes("ж".repeat(100), 21)), 21, "9 two-byte letters and the ellipsis");
  assert.equal(cutBytes("😀😀😀", 8), "😀…", "a four-byte character is kept whole or dropped");
  for (const max of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const cut = cutBytes("я😀я😀", max);
    assert.ok(size(cut) <= max, `${max}: ${size(cut)} bytes`);
    assert.doesNotMatch(cut, /�/);
  }
});

test("a message keeps to its size limit and names what it leaves out", () => {
  const blocks = Array.from({ length: 40 }, (_, i) => ({ id: `sh_${i}`, text: "z".repeat(400) }));
  const message = layoutMessage(blocks, ["notice"], "footer").text;
  assert.ok(size(message) <= MESSAGE_CAP);
  assert.match(message, /Not shown, see the watchdog tool: also due: sh_\d+/);
  assert.ok(message.startsWith("notice"));
  assert.ok(message.endsWith("footer"));

  // Notices come first; those that do not fit are counted, and so are the commands.
  const notices = Array.from({ length: 30 }, (_, i) => `notice ${i} ${"ж".repeat(200)}`);
  const crowded = layoutMessage(blocks, notices, "footer").text;
  assert.ok(size(crowded) <= MESSAGE_CAP, `${size(crowded)} bytes`);
  assert.match(crowded, /\d+ more notices about automatic kills/);
  assert.ok(crowded.endsWith("footer"));
  assert.doesNotMatch(crowded, /�/);

  // One block that is too large by itself is cut, not dropped.
  const huge = layoutMessage([{ id: "sh_1", text: "я".repeat(20_000) }], [], "footer").text;
  assert.ok(size(huge) <= MESSAGE_CAP);
  assert.ok(huge.startsWith("яяя") && huge.endsWith("footer"));

  // A long list of skipped ids is cut as well.
  const many = Array.from({ length: 400 }, (_, i) => ({ id: `sh_${"0".repeat(26)}${i}`, text: "z".repeat(3000) }));
  assert.ok(size(layoutMessage(many, [], "").text) <= MESSAGE_CAP);
  assert.equal(layoutMessage([], ["only a notice"], "").text, "only a notice");
});
