/* eslint-disable strict */
/* eslint-disable indent */
const assert = require("assert");
const rewire = require("rewire");

const sri4nodeAttachments = rewire("../js/sri4node-attachments.js");
const getSafeFilename = sri4nodeAttachments.__get__("getSafeFilename");
const chunkArray = sri4nodeAttachments.__get__("chunkArray");
const S3_DELETE_MAX_KEYS = sri4nodeAttachments.__get__("S3_DELETE_MAX_KEYS");
const shortenFilenameForTmp = sri4nodeAttachments.__get__("shortenFilenameForTmp");
const TMP_FILENAME_MAX_CHARS = sri4nodeAttachments.__get__("TMP_FILENAME_MAX_CHARS");

describe("shortenFilenameForTmp (tmp and backup names)", () => {
  it("keeps a short filename unchanged", () => {
    assert.equal(shortenFilenameForTmp("a.png"), "a.png");
  });

  it("keeps the end of a long filename", () => {
    const filename = `${"x".repeat(300)}.png`;
    const shortened = shortenFilenameForTmp(filename);
    assert.equal(shortened.length, TMP_FILENAME_MAX_CHARS);
    assert.ok(shortened.endsWith(".png"));
  });

  it("truncates by code point, so no surrogate pair is cut (encodeURI must not throw)", () => {
    // 100 emoji (2 UTF-16 code units each) + a.png: a slice by code unit starts inside a pair
    const filename = `${"😀".repeat(100)}a.png`;
    assert.ok(filename.length > TMP_FILENAME_MAX_CHARS);
    const shortened = shortenFilenameForTmp(filename);
    assert.doesNotThrow(() => encodeURI(`/bucket/${shortened}.tmp`));
    assert.ok(shortened.endsWith("a.png"));
    assert.ok(filename.endsWith(shortened));
    assert.ok(Array.from(shortened).length <= TMP_FILENAME_MAX_CHARS);
  });
});

// AWS S3 guidelines: https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-keys.html
describe("getSafeFilename", () => {
  const testCases = [
    {
      description: "Should allow all safe characters",
      filename: "blab-25_THING!.*'().png",
      expected: "blab-25_THING!.*'().png",
    },
    {
      description:
        "Should replace characters that require special handling with underscores.",
      filename: "blub+blob?&$@=;/:+ ,?56.jpg",
      expected: "blub_blob____________56.jpg",
    },
    {
      description: "Should replace characters to avoid with underscores.",
      filename: 'i\\{^%}`]["call><~#|.bs',
      expected: "i_________call_____.bs",
    },
    {
      description: "Should decode any encoded characters.",
      filename: "bl%2Fub%23%2A.pdf",
      expected: "bl_ub_*.pdf",
    },
  ];

  testCases.forEach((c) => {
    it(c.description, () => {
      assert.equal(getSafeFilename(c.filename), c.expected);
    });
  });
});

describe("chunkArray (used to stay within the S3 DeleteObjects limit)", () => {
  it("returns no chunks for an empty array", () => {
    assert.deepEqual(chunkArray([], S3_DELETE_MAX_KEYS), []);
  });

  it("splits 1002 keys into chunks of at most 1000 keys", () => {
    const keys = Array.from({ length: 1002 }, (_, i) => `key${i}`);
    const chunks = chunkArray(keys, S3_DELETE_MAX_KEYS);
    assert.equal(S3_DELETE_MAX_KEYS, 1000);
    assert.deepEqual(chunks.map((c) => c.length), [1000, 2]);
    assert.deepEqual(chunks.flat(), keys);
  });

  it("keeps exactly 1000 keys in one chunk", () => {
    const keys = Array.from({ length: 1000 }, (_, i) => `key${i}`);
    assert.deepEqual(chunkArray(keys, S3_DELETE_MAX_KEYS).map((c) => c.length), [1000]);
  });
});
