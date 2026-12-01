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

describe("finalization of S3 changes after the database transaction", () => {
  const finalizeTx = sri4nodeAttachments.__get__("finalizeTx");
  const pendingS3ChangesByTx = sri4nodeAttachments.__get__("pendingS3ChangesByTx");
  const attachmentsPlugin = sri4nodeAttachments.__get__("attachmentsPlugin");
  const finalizationStateByRouteId = sri4nodeAttachments.__get__("finalizationStateByRouteId");

  /** registers pending changes for a fake transaction, returns the fence connection log */
  function registerPending(tx, changes, { fenceLost = false, fenceDown = false } = {}) {
    const fenceLog = [];
    const fenceConnection = {
      any: async (sql) => {
        if (fenceDown) {
          throw new Error("Connection terminated unexpectedly");
        }
        fenceLog.push(sql);
      },
      done: (kill) => fenceLog.push(kill ? "done(kill)" : "done"),
    };
    pendingS3ChangesByTx.set(
      tx.ctx,
      Promise.resolve({ fenceConnection, fenceKeys: new Map(), changes, fenceLost })
    );
    return fenceLog;
  }

  /** a change that records its calls (with a delay, to detect parallel undo) */
  function recordingChange(name, log, delayMs = 0) {
    const record = (what) => async () => {
      log.push(`${what} ${name} start`);
      await new Promise((r) => setTimeout(r, delayMs));
      log.push(`${what} ${name} end`);
    };
    return { onCommit: record("commit"), onRollback: record("rollback"), onUnknown: (reason) => log.push(`unknown ${name} ${reason}`) };
  }

  const rolledBack = () => ({ ctx: { finish: new Date(), success: false, result: "txRejected" } });

  it("undoes the changes one at a time in reverse order (same file changed twice)", async () => {
    const log = [];
    const tx = rolledBack();
    const fenceLog = registerPending(tx, [recordingChange("first", log, 30), recordingChange("second", log, 10)]);
    await finalizeTx(tx, "afterRequest");
    assert.deepEqual(log, ["rollback second start", "rollback second end", "rollback first start", "rollback first end"]);
    // the fence is released after the undo
    assert.deepEqual(fenceLog, ["SELECT 1", "SELECT pg_advisory_unlock_all()", "done"]);
  });

  it("lets the undo of an earlier change of the same file expect the state the later undo restored", async () => {
    const log = [];
    const tx = rolledBack();
    // a restored copy can get another ETag than the original (multipart objects, SSE-KMS)
    const first = {
      ...recordingChange("first", log),
      target: "X",
      setExpectedEtag: (etag) => log.push(`first expects ${etag}`),
    };
    const other = { ...recordingChange("other", log), target: "Y", setExpectedEtag: (etag) => log.push(`other expects ${etag}`) };
    const second = {
      ...recordingChange("second", log),
      target: "X",
      onRollback: async () => {
        log.push("rollback second");
        return '"e3"';
      },
    };
    registerPending(tx, [first, other, second]);
    await finalizeTx(tx, "afterRequest");
    assert.deepEqual(log, [
      "rollback second",
      'first expects "e3"',
      "rollback other start",
      "rollback other end",
      "rollback first start",
      "rollback first end",
    ]);
  });

  it("removes the backups after a commit", async () => {
    const log = [];
    const tx = { ctx: { finish: new Date(), success: true, result: undefined } };
    registerPending(tx, [recordingChange("a", log)]);
    await finalizeTx(tx, "afterRequest");
    assert.deepEqual(log, ["commit a start", "commit a end"]);
  });

  it("undoes a running transaction in the errorHandler (sri4node rolls it back right after)", async () => {
    const log = [];
    const tx = { ctx: {} };
    registerPending(tx, [recordingChange("a", log)]);
    await finalizeTx(tx, "errorHandler");
    assert.deepEqual(log, ["rollback a start", "rollback a end"]);
  });

  it("waits for a running transaction in afterRequest (keeps the fence)", async () => {
    const log = [];
    const tx = { ctx: {} };
    const fenceLog = registerPending(tx, [recordingChange("a", log)]);
    await finalizeTx(tx, "afterRequest");
    assert.deepEqual(log, []);
    assert.deepEqual(fenceLog, []);
    pendingS3ChangesByTx.delete(tx.ctx);
  });

  it("keeps the backups when the outcome is unknown (failing COMMIT)", async () => {
    const log = [];
    const tx = { ctx: { finish: new Date(), success: false, result: new Error("connection lost during commit") } };
    registerPending(tx, [recordingChange("a", log)]);
    await finalizeTx(tx, "errorHandler");
    assert.deepEqual(log, [
      "unknown a the outcome of the database transaction is unknown (connection lost during commit)",
    ]);
  });

  it("keeps the backups instead of undoing when the fence connection was lost", async () => {
    const log = [];
    const tx = rolledBack();
    const fenceLog = registerPending(tx, [recordingChange("a", log)], { fenceLost: true });
    await finalizeTx(tx, "afterRequest");
    assert.equal(log.length, 1);
    assert.match(log[0], /^unknown a .*rolled back, but the fence connection was lost/);
    assert.deepEqual(fenceLog, ["done(kill)"]);
  });

  it("still undoes conditional changes when the fence connection was lost (S3 checks the state itself)", async () => {
    const log = [];
    const tx = rolledBack();
    const conditional = { ...recordingChange("conditional", log), conditional: true };
    const fenceLog = registerPending(tx, [conditional, recordingChange("plain", log)], { fenceLost: true });
    await finalizeTx(tx, "afterRequest");
    assert.equal(log.length, 3);
    assert.match(log[0], /^unknown plain .*fence connection was lost/);
    assert.deepEqual(log.slice(1), ["rollback conditional start", "rollback conditional end"]);
    assert.deepEqual(fenceLog, ["done(kill)"]);
  });

  it("keeps the backups instead of undoing when the fence connection does not answer", async () => {
    const log = [];
    const tx = rolledBack();
    const fenceLog = registerPending(tx, [recordingChange("a", log)], { fenceDown: true });
    await finalizeTx(tx, "afterRequest");
    assert.equal(log.length, 1);
    assert.match(log[0], /fence connection was lost/);
    assert.deepEqual(fenceLog, ["done(kill)"]);
  });

  it("notices the loss of the fence connection (error or end of its client)", async () => {
    const { EventEmitter } = require("events");
    const getPendingTx = sri4nodeAttachments.__get__("getPendingTx");
    for (const event of ["error", "end"]) {
      const client = new EventEmitter();
      const fenceConnection = { client, any: async () => {}, done: () => {} };
      const tx = { ctx: {} };
      // eslint-disable-next-line no-await-in-loop
      const pending = await getPendingTx({ fenceDb: { connect: async () => fenceConnection } }, tx);
      assert.ok(!pending.fenceLost);
      client.emit(event, new Error("connection lost"));
      assert.equal(pending.fenceLost, true, `not noticed: ${event}`);
      pending.stopWatchingFence();
      assert.equal(client.listenerCount("error") + client.listenerCount("end"), 0);
      clearInterval(pending.watchdog);
      pendingS3ChangesByTx.delete(tx.ctx);
    }
  });

  it("finalizes only once (hooks and watchdog)", async () => {
    const log = [];
    const tx = rolledBack();
    registerPending(tx, [recordingChange("a", log, 10)]);
    await Promise.all([finalizeTx(tx, "errorHandler"), finalizeTx(tx, "afterRequest"), finalizeTx(tx, "watchdog")]);
    assert.deepEqual(log, ["rollback a start", "rollback a end"]);
  });

  it("finalizes the changes of a nested transaction (batch sub-list) with the outermost one", async () => {
    const log = [];
    const rootCtx = {};
    // the savepoint of a batch sub-list was released (success), the batch transaction still runs
    const savepoint = { ctx: { parent: rootCtx, finish: new Date(), success: true } };
    registerPending({ ctx: rootCtx }, [recordingChange("a", log)]);
    await finalizeTx(savepoint, "watchdog");
    assert.deepEqual(log, [], "finalized at the end of the savepoint");
    // the batch transaction is rolled back
    Object.assign(rootCtx, { finish: new Date(), success: false, result: "txRejected" });
    await finalizeTx({ ctx: rootCtx }, "afterRequest");
    assert.deepEqual(log, ["rollback a start", "rollback a end"]);
  });

  it("waits for requests of the transaction that are still working on S3 before finalizing", async () => {
    const enterS3Work = sri4nodeAttachments.__get__("enterS3Work");
    const registerS3Change = sri4nodeAttachments.__get__("registerS3Change");
    const log = [];
    // the errorHandler of request A fires while request B (same transaction) is still promoting
    const tx = { ctx: {} };
    registerPending(tx, [recordingChange("a", log)]);
    const pending = await pendingS3ChangesByTx.get(tx.ctx);
    const leaveB = enterS3Work(pending);
    const finalized = finalizeTx(tx, "errorHandler");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(log, [], "finalized while a request was still working on S3");
    assert.throws(() => enterS3Work(pending), /already being finalized/, "a new request could still start");
    registerS3Change(pending, recordingChange("b", log));
    leaveB();
    await finalized;
    assert.deepEqual(log, ["rollback b start", "rollback b end", "rollback a start", "rollback a end"]);
    // a request that starts after the finalization gets the closed entry, not a new one
    const getPendingTx = sri4nodeAttachments.__get__("getPendingTx");
    const again = await getPendingTx({ fenceDb: { connect: async () => assert.fail("a new fence connection") } }, tx);
    assert.equal(again, pending);
    assert.throws(() => enterS3Work(again), /already being finalized/);
  });

  it("refuses a transaction without pg-promise context, without taking a fence connection", async () => {
    const getPendingTx = sri4nodeAttachments.__get__("getPendingTx");
    let connected = false;
    const state = { fenceDb: { connect: async () => { connected = true; } }, routeIds: [] };
    await assert.rejects(getPendingTx(state, {}), /no pg-promise context/);
    await assert.rejects(getPendingTx(state, undefined), /no pg-promise context/);
    assert.equal(connected, false);
  });

  it("lets every caller of the same transaction wait until the fence lock is acquired", async () => {
    const lockFence = sri4nodeAttachments.__get__("lockFence");
    let release;
    const lockAcquired = new Promise((r) => {
      release = r;
    });
    const queries = [];
    const pending = {
      fenceConnection: { any: async (_sql, params) => { queries.push(params[1]); await lockAcquired; } },
      fenceKeys: new Map(),
      changes: [],
    };
    const done = [];
    // the lock is still held by a previous request that is finalizing
    const first = lockFence(pending, ["bucket/a"]).then(() => done.push("first"));
    const second = lockFence(pending, ["bucket/a"]).then(() => done.push("second"));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(done, [], "a caller continued before the lock was acquired");
    release();
    await Promise.all([first, second]);
    assert.deepEqual(done.sort(), ["first", "second"]);
    assert.deepEqual(queries, ["bucket/a"], "the lock is requested once");
  });

  it("bounds the wait for a fence lock and does not cache a failed acquisition", async () => {
    const lockFence = sri4nodeAttachments.__get__("lockFence");
    const queries = [];
    let fail = true;
    const pending = {
      fenceConnection: {
        any: async (sql, params) => {
          queries.push({ sql, params });
          if (fail) {
            fail = false;
            throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
          }
        },
      },
      fenceKeys: new Map(),
      changes: [],
    };
    await assert.rejects(lockFence(pending, ["bucket/a"], 5000), /lock timeout/);
    // a later caller of the same transaction tries again instead of getting the cached failure
    await lockFence(pending, ["bucket/a"], 5000);
    assert.equal(queries.length, 2);
    assert.match(queries[0].sql, /SET lock_timeout = \$3; SELECT pg_advisory_lock/);
    assert.equal(queries[0].params[2], 5000);
  });

  describe("install binds the routes to the database of their own configuration", () => {
    function fakeDb(name) {
      return {
        $cn: { host: name, max: 3 },
        $pool: { options: { max: 3 } },
        $config: { pgp: (cn) => ({ name: `fence of ${cn.host}`, cn, $pool: { end: async () => {} } }) },
      };
    }

    it("uses a pool of its own per configuration", () => {
      const route1 = { sri4nodeAttachmentsRouteId: "route-1" };
      const route2 = { sri4nodeAttachmentsRouteId: "route-2" };
      attachmentsPlugin.install({ resources: [{ customRoutes: [route1] }] }, fakeDb("db1"));
      attachmentsPlugin.install({ resources: [{ customRoutes: [route2] }] }, fakeDb("db2"));
      assert.equal(finalizationStateByRouteId.get("route-1").fenceDb.name, "fence of db1");
      assert.equal(finalizationStateByRouteId.get("route-2").fenceDb.name, "fence of db2");
      assert.equal(finalizationStateByRouteId.get("route-1").fenceDb.cn.application_name, "sri4node-attachments-fence");
    });

    it("binds the routes again after close (configure, close, configure in the same process)", async () => {
      const route = { sri4nodeAttachmentsRouteId: "route-reconfigured" };
      const config1 = { resources: [{ customRoutes: [route] }] };
      attachmentsPlugin.install(config1, fakeDb("db1"));
      await attachmentsPlugin.close(config1);
      assert.ok(!finalizationStateByRouteId.has("route-reconfigured"));
      attachmentsPlugin.install({ resources: [{ customRoutes: [route] }] }, fakeDb("db2"));
      assert.equal(finalizationStateByRouteId.get("route-reconfigured").fenceDb.name, "fence of db2");
    });

    it("refuses a route object that is used in two configurations", () => {
      const route = { sri4nodeAttachmentsRouteId: "route-shared" };
      attachmentsPlugin.install({ resources: [{ customRoutes: [route] }] }, fakeDb("db1"));
      assert.throws(
        () => attachmentsPlugin.install({ resources: [{ customRoutes: [route] }] }, fakeDb("db2")),
        /more than one sri4node configuration/
      );
    });
  });
});

describe("requireConditionalHeaders (an SDK that silently drops a write condition)", () => {
  const S3 = require("@aws-sdk/client-s3");
  const requireConditionalHeaders = sri4nodeAttachments.__get__("requireConditionalHeaders");

  /** a client that never reaches the network; stripHeader emulates an SDK without the member */
  function guardedClient(stripHeader) {
    const client = new S3.S3Client({
      region: "eu-west-1",
      endpoint: "http://localhost:1",
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: "x", secretAccessKey: "y" },
    });
    requireConditionalHeaders(client);
    if (stripHeader) {
      client.middlewareStack.add(
        (next) => async (args) => {
          Object.keys(args.request.headers)
            .filter((h) => h.toLowerCase() === stripHeader)
            .forEach((h) => delete args.request.headers[h]);
          return next(args);
        },
        { step: "build", priority: "high", name: "stripConditionHeader" }
      );
    }
    client.middlewareStack.add(
      () => async () => {
        throw new Error("reached the network");
      },
      { step: "finalizeRequest", priority: "low", name: "stopBeforeNetwork" }
    );
    return client;
  }

  /**
   * Runs the middleware of the command like client.send, but without S3Client.prototype.send:
   * the tests emulate the conditions there for s3mock (see emulateConditionalWrites).
   */
  function send(client, command) {
    return command.resolveMiddleware(client.middlewareStack, client.config, {})({ input: command.input });
  }

  const commands = [
    ["CopyObject with If-Match", "if-match", () => new S3.CopyObjectCommand({ Bucket: "b", Key: "t", CopySource: "/b/s", IfMatch: '"etag"' })],
    ["CopyObject with If-None-Match", "if-none-match", () => new S3.CopyObjectCommand({ Bucket: "b", Key: "t", CopySource: "/b/s", IfNoneMatch: "*" })],
    ["DeleteObject with If-Match", "if-match", () => new S3.DeleteObjectCommand({ Bucket: "b", Key: "t", IfMatch: '"etag"' })],
  ];

  commands.forEach(([name, header, command]) => {
    it(`refuses ${name} when the header is not sent`, async () => {
      await assert.rejects(send(guardedClient(header), command()), /does not send If(None)?Match/);
    });

    it(`sends ${name} when the header is present`, async () => {
      await assert.rejects(send(guardedClient(), command()), /reached the network/);
    });
  });

  it("does not interfere with requests without a condition", async () => {
    await assert.rejects(
      send(guardedClient("if-match"), new S3.DeleteObjectCommand({ Bucket: "b", Key: "t" })),
      /reached the network/
    );
  });
});

describe("delete with conditionalWrites disabled (DeleteObjects reports errors per object)", () => {
  const S3 = require("@aws-sdk/client-s3");
  const sriErrors = [];
  class SriError extends Error {
    constructor(obj) {
      super(obj?.errors?.[0]?.code);
      Object.assign(this, obj);
    }
  }
  const fakeSri4node = {
    debug: () => {},
    error: (e) => sriErrors.push(e),
    errorToLogObject: (e) => ({ message: e?.message }),
  };

  it("fails the delete when S3 did not delete the file (instead of reporting success)", async () => {
    const originalSend = S3.S3Client.prototype.send;
    const sent = [];
    S3.S3Client.prototype.send = async function (command) {
      sent.push(command.constructor.name);
      if (command.constructor.name === "HeadBucketCommand") return {};
      if (command.constructor.name === "DeleteObjectsCommand") {
        return {
          Deleted: [],
          Errors: command.input.Delete.Objects.map(({ Key }) => ({ Key, Code: "AccessDenied", Message: "denied" })),
        };
      }
      throw new Error(`unexpected ${command.constructor.name}`);
    };
    try {
      const utils = await sri4nodeAttachments.sri4nodeAttachmentUtilsFactory(
        { s3bucket: "bucket", s3key: "k", s3secret: "s", endpoint: "http://localhost:1", conditionalWrites: false },
        fakeSri4node
      );
      const route = utils.customRouteForDelete(async () => "a.png", async () => {});
      // a pg-promise transaction (for the advisory locks), without the finalization plugin
      const tx = { ctx: {}, any: async () => [] };
      const sriRequest = { params: { key: "res1", attachmentKey: "k1" }, SriError };
      await assert.rejects(route.handler(tx, sriRequest, {}, {}), (err) => err.status === 500);
      assert.ok(sent.includes("DeleteObjectsCommand"));
    } finally {
      S3.S3Client.prototype.send = originalSend;
    }
  });
});

describe("delete of a file that HEAD and GET answer with 403, plugin installed", () => {
  const S3 = require("@aws-sdk/client-s3");
  const attachmentsPlugin = sri4nodeAttachments.__get__("attachmentsPlugin");
  const finalizeTx = sri4nodeAttachments.__get__("finalizeTx");
  class SriError extends Error {
    constructor(obj) {
      super(obj?.errors?.[0]?.code);
      Object.assign(this, obj);
    }
  }
  const fakeSri4node = { debug: () => {}, error: () => {}, errorToLogObject: (e) => ({ message: e?.message }) };
  const forbidden = () =>
    Object.assign(new Error("AccessDenied"), { name: "AccessDenied", $fault: "client", $metadata: { httpStatusCode: 403 } });

  it("succeeds without deleting it: missing (without s3:ListBucket) or not readable, so it can not be backed up", async () => {
    const originalSend = S3.S3Client.prototype.send;
    const sent = [];
    S3.S3Client.prototype.send = async function (command) {
      const name = command.constructor.name;
      sent.push(name);
      if (name === "HeadBucketCommand") return {};
      if (name === "DeleteObjectsCommand") return { Deleted: command.input.Delete.Objects };
      // without s3:ListBucket a missing object answers 403
      throw forbidden();
    };
    const config = { resources: [] };
    const tx = { ctx: {}, any: async () => [] };
    try {
      const utils = await sri4nodeAttachments.sri4nodeAttachmentUtilsFactory(
        { s3bucket: "bucket", s3key: "k", s3secret: "s", endpoint: "http://localhost:1", conditionalWrites: false },
        fakeSri4node
      );
      const route = utils.customRouteForDelete(async () => "gone.png", async () => {});
      config.resources.push({ customRoutes: [route] });
      const locks = [];
      tx.any = async (sql) => {
        locks.push(sql.includes("xact") ? "tx" : sql);
        return [];
      };
      const fenceConnection = {
        any: async (sql) => {
          locks.push(sql.includes("pg_advisory_lock") ? "fence" : sql);
          return [];
        },
        done: () => {},
      };
      attachmentsPlugin.install(config, {
        $cn: { host: "fake" },
        $config: { pgp: () => ({ connect: async () => fenceConnection, $pool: { end: async () => {} } }) },
      });
      const sriRequest = { params: { key: "res1", attachmentKey: "k1" }, SriError };
      const res = await route.handler(tx, sriRequest, {}, {});
      assert.equal(res.status, 204);
      assert.ok(!sent.includes("DeleteObjectsCommand"), "a file without backup was deleted");
      assert.ok(!sent.includes("CopyObjectCommand"), "a backup of a forbidden file was attempted");
      // the fence before the transaction lock: never wait on a fence while holding a tx lock
      assert.deepEqual(locks.filter((l) => l === "fence" || l === "tx"), ["fence", "tx"]);
    } finally {
      S3.S3Client.prototype.send = originalSend;
      Object.assign(tx.ctx, { finish: new Date(), success: true });
      await finalizeTx(tx, "afterRequest");
      await attachmentsPlugin.close(config);
    }
  });
});
