const pEvent = require("p-event");
const S3 = require("@aws-sdk/client-s3");
const { Upload } = require("@aws-sdk/lib-storage");
const mime = require("mime-types");
const { randomUUID: uuidv4 } = require("crypto");
const { Buffer } = require("buffer");
const { pipeline } = require("stream");
const { promisify } = require("util");

const pipelineAsync = promisify(pipeline);

/**
 * When uploading a file via a POST multipart message, there must be a 'field' called body,
 * which describes which file(s) are being sent.
 * This field must contain a JSON.stringified JSON array that contains objects that must respect
 * a common format.
 * This format is typed here separately. On single file uplods the body does not have to be an array
 * and can also be a single object
 * @typedef { {
 *    file: string, // the  filename
 *    fileHref: string,
 *    attachment: {
 *      key: string,
 *      description?: string,
 *      name: string,
 *      href: string,
 *    },
 *    resource: {
 *      href: string,
 *    },
 *    ignoreNotFound?: boolean,
 * } } TMultiPartSingleBodyForFileUploads
 *
 * @typedef { TMultiPartSingleBodyForFileUploads & { fileHref: string, originalFilename?: string } } TBodyForFileCopy
 *
 * @typedef { TMultiPartSingleBodyForFileUploads & { fileObj: TFileObj } } TMultiPartSingleBodyForFileUploadsWithFileObj
 *
 * @typedef { import("stream").Readable } TReadableStream
 *
 *
 * The runAfterUpload functions expect the 'file' property in the file object to be an object.
 * This is contrary to the upload object where the 'file' property is the filename. Therefore
 * internally 'file' remains the filename and extra information is stored in the 'fileObj'
 * property.
 *  ==> Use another type for the after upload handler.
 * @typedef { Omit<TMultiPartSingleBodyForFileUploads, 'file'> & { file: TFileObj }} TMultiPartSingleBodyForAfterUploadHandler
 */

/**
 * @typedef { {
 *  filename: string,
 *  originalFilename?: string,
 *  tmpFileName?: string,
 *  mimetype: string,
 *  file?: import('stream').Readable,
 *  fields?: Record<string, any>,
 *  hash?: string,
 *  size?: number,
 * } } TFileObj
 */

/** S3 DeleteObjects accepts at most 1000 keys per request */
const S3_DELETE_MAX_KEYS = 1000;

/** S3 object keys are at most 1024 bytes long (UTF-8) */
const S3_MAX_KEY_BYTES = 1024;

/**
 * Number of characters of the filename kept in tmp and backup names: these names only need to be
 * unique (the uuid) and recognizable, they may not become longer than S3_MAX_KEY_BYTES for a
 * filename whose real S3 key does fit.
 */
const TMP_FILENAME_MAX_CHARS = 200;

/**
 * Keeps the end of a long filename for a tmp or backup name (the extension is the most
 * recognizable part). Truncates by Unicode code point, not by UTF-16 code unit: a copied filename
 * can contain e.g. emoji, and cutting inside a surrogate pair leaves an unpaired surrogate on
 * which encodeURI (of the CopySource) throws a URIError.
 * @param {string} filename
 * @returns {string}
 */
function shortenFilenameForTmp(filename) {
  const codePoints = Array.from(filename);
  return codePoints.length > TMP_FILENAME_MAX_CHARS
    ? codePoints.slice(-TMP_FILENAME_MAX_CHARS).join("")
    : filename;
}

/**
 * Splits an array into chunks of at most size elements.
 * @template T
 * @param {Array<T>} arr
 * @param {number} size
 * @returns {Array<Array<T>>}
 */
function chunkArray(arr, size) {
  const chunks = [];
  for (let offset = 0; offset < arr.length; offset += size) {
    chunks.push(arr.slice(offset, offset + size));
  }
  return chunks;
}

/**
 * Takes a transaction-scoped PostgreSQL advisory lock per key, in sorted order (to avoid
 * deadlocks). The locks are held until the transaction ends.
 * @param {any} t pg-promise transaction
 * @param {string[]} keys
 */
async function lockKeysInTx(t, keys) {
  for (const key of [...new Set(keys)].sort()) {
    // eslint-disable-next-line no-await-in-loop
    await t.any(
      "SELECT pg_advisory_xact_lock(hashtext('sri4node-attachments'), hashtext($1))",
      [key]
    );
  }
}

/*
 * Finalization of S3 changes after the database transaction of the request has ended.
 *
 * S3 changes (promoted uploads/copies, deleted files) are made inside the request handler, but the
 * database transaction can still be rolled back afterwards (dryRun, a client abort after the
 * handler, a failing commit, another failing request in the same batch, ...). Therefore the
 * backups of overwritten or deleted files are only removed once the transaction is committed;
 * when it is rolled back, the S3 changes are undone.
 *
 * This needs `attachmentsPlugin` in sriConfig.plugins. Its install:
 *  - binds the attachment routes of that configuration to a small connection pool of its own
 *    (same database as sri4node, so no connection is borrowed from the sri4node pool while a
 *    request holds one, which could deadlock on a busy or small pool)
 *  - adds an errorHandler hook (runs before sri4node rolls back the transaction) and an
 *    afterRequest hook (runs after the commit or rollback) that finalize the S3 changes
 *
 * The outcome of the transaction is taken from the pg-promise transaction context (ctx.finish,
 * ctx.success, ctx.result are set once COMMIT or ROLLBACK has been executed), no query is needed.
 *
 * Exclusion until the finalization is done ("fence"): the advisory locks of the transaction (see
 * lockKeysInTx) are released by its COMMIT or ROLLBACK, before S3 is finalized. Therefore the same
 * keys are also locked at session level on a connection of the own pool, and only released once
 * the S3 changes are finalized, so a request waits for a previous request until that one is
 * finalized as well.
 * No deadlock that PostgreSQL can not detect: the fence connection is taken before any lock; a
 * request takes the fence locks first (sorted) and its transaction locks only once it holds the
 * fence of all its keys, so it never waits on a fence while holding a transaction lock (a fence is
 * only released once its transaction is finalized, a dependency PostgreSQL does not see). A
 * transaction lock is then only contended by requests without the plugin. Waits between fences
 * (e.g. two batches whose sub-lists take their keys in another order) are waits between fence
 * sessions, which PostgreSQL detects. A finalization never waits for a database lock.
 * A cycle through a fence and locks of the application itself (e.g. a row locked by
 * runAfterUpload, or by an earlier request in the same batch, while another request that holds
 * the fence waits for that row) can not be prevented by an order. Therefore the wait for a fence
 * is bounded (fenceLockTimeoutMs, PostgreSQL lock_timeout on the fence connection): it fails with
 * 503 file.busy, the transaction is rolled back and the other request can continue.
 */

const FENCE_LOCK_NAMESPACE = "sri4node-attachments-fence";

/** check interval for transactions that ended without a finalizing hook (e.g. a failing hook) */
const FINALIZATION_WATCHDOG_MS = 1000;

/**
 * @typedef { {
 *   onCommit: () => Promise<void>,
 *   onRollback: () => Promise<string | null | undefined>,
 *   onUnknown: (situation: string) => void,
 *   conditional?: boolean,
 *   target?: string,
 *   setExpectedEtag?: (etag: string | null) => void,
 * } } TPendingS3Change
 *  onRollback: resolves to the ETag of the target after the undo (null: removed, undefined:
 *  unknown or left as is), so the undo of an earlier change of the same target in the same
 *  transaction expects that state (setExpectedEtag): a restored copy can get another ETag than the
 *  original (multipart objects, SSE-KMS)
 *  conditional: the undo is a conditional S3 write (S3 itself refuses it when the file was
 *  changed by someone else), so it is safe without the fence as well
 * @typedef { { fenceDb: any, routeIds: string[] } } TFinalizationState
 * @typedef { {
 *   fenceConnection: any,
 *   fenceKeys: Map<string, Promise<unknown>>,
 *   changes: Array<TPendingS3Change>,
 *   finalizing?: Promise<void>,
 *   watchdog?: ReturnType<typeof setInterval>,
 *   fenceLost?: boolean,
 *   stopWatchingFence?: () => void,
 *   active?: number,
 *   whenIdle?: Array<() => void>,
 *   closed?: boolean,
 * } } TPendingTx
 *  active: the number of requests of the transaction that are working on S3 (between
 *  lockS3Objects and its unlock); closed: finalization started, no request can start anymore
 */

/** @type {Map<string, TFinalizationState>} finalization state of the configuration of a route */
const finalizationStateByRouteId = new Map();

/** @type {WeakMap<object, TFinalizationState>} finalization state per sri4node configuration */
const finalizationStateByConfig = new WeakMap();

/**
 * @type {WeakMap<object, Promise<TPendingTx>>} pending S3 changes per database transaction, by
 * the pg-promise context of the outermost transaction (see getRootTxContext)
 */
const pendingS3ChangesByTx = new WeakMap();

/**
 * Returns the pg-promise context of the outermost transaction. The requests of a batch with
 * sub-lists get a nested transaction (a savepoint, see sri4node batchOperation): its changes are
 * only final when the outermost transaction (sriRequest.dbT of the batch request) is committed.
 * @param {any} tx
 * @returns {any}
 */
function getRootTxContext(tx) {
  let ctx = tx?.ctx;
  while (ctx?.parent) {
    ctx = ctx.parent;
  }
  return ctx;
}

/** @type {WeakMap<object, Map<string, Promise<void>>>} per outermost transaction: key -> queue */
const keyQueuesByTx = new WeakMap();

/**
 * Serializes the operations on the same S3 objects within one (outermost) transaction. The
 * advisory locks do not: they are reentrant within the transaction, and the fence is shared by
 * the requests of a batch (that run in parallel, in the same transaction). Without this, one
 * request could back up content promoted by another one before that one registered its change,
 * and a rollback would restore that intermediate content instead of the original.
 * Keys are taken in sorted order (no deadlock between requests of the same transaction). The
 * returned function must be called once the S3 work is done and the changes are registered, within
 * the same handler: holding it across a sri4node phase could deadlock the batch.
 * @param {any} tx
 * @param {string[]} keys
 * @returns {Promise<() => void>} releases the keys
 */
async function lockKeysInProcess(tx, keys) {
  const rootCtx = getRootTxContext(tx) ?? tx;
  let queues = keyQueuesByTx.get(rootCtx);
  if (!queues) {
    queues = new Map();
    keyQueuesByTx.set(rootCtx, queues);
  }
  /** @type {Array<() => void>} */
  const releases = [];
  for (const key of [...new Set(keys)].sort()) {
    const previous = queues.get(key) ?? Promise.resolve();
    /** @type {() => void} */
    let release = () => {};
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    queues.set(key, tail);
    releases.push(() => {
      release();
      if (queues.get(key) === tail) {
        queues.delete(key);
      }
    });
    // eslint-disable-next-line no-await-in-loop
    await previous;
  }
  return () => releases.forEach((r) => r());
}

/**
 * Returns the pending S3 changes of a transaction, registering the transaction on first use: a
 * fence connection is taken from the own pool of the configuration of the route.
 * Must be called before any advisory lock is taken in the transaction (see above).
 * @param {TFinalizationState} state
 * @param {any} tx
 * @returns {Promise<TPendingTx>}
 */
function getPendingTx(state, tx) {
  const rootCtx = getRootTxContext(tx);
  if (!rootCtx) {
    // the outcome of the transaction can not be followed (see lockS3Objects)
    return Promise.reject(new Error("[sri4node-attachments] the transaction has no pg-promise context"));
  }
  let pendingPromise = pendingS3ChangesByTx.get(rootCtx);
  if (!pendingPromise) {
    pendingPromise = (async () => {
      const fenceConnection = await state.fenceDb.connect();
      /** @type {TPendingTx} */
      const pending = { fenceConnection, fenceKeys: new Map(), changes: [] };
      // a lost fence connection releases its locks: from then on others can change the files
      const client = fenceConnection.client;
      if (client?.on) {
        const onLost = () => {
          pending.fenceLost = true;
        };
        client.on("error", onLost);
        client.on("end", onLost);
        pending.stopWatchingFence = () => {
          client.removeListener("error", onLost);
          client.removeListener("end", onLost);
        };
      }
      // the hooks finalize; this only catches a transaction that ended without them
      pending.watchdog = setInterval(() => {
        if (rootCtx.finish) {
          finalizeTxContext(rootCtx, "watchdog").catch(() => {});
        }
      }, FINALIZATION_WATCHDOG_MS);
      pending.watchdog.unref?.();
      return pending;
    })();
    // a failure is not cached, so the next call tries again
    pendingPromise.catch(() => pendingS3ChangesByTx.delete(rootCtx));
    pendingS3ChangesByTx.set(rootCtx, pendingPromise);
  }
  return pendingPromise;
}

/**
 * Marks a request of the transaction as working on S3, until the returned function is called.
 * Refused once the finalization started: its S3 changes could not be finalized anymore.
 * @param {TPendingTx} pending
 * @returns {() => void}
 */
function enterS3Work(pending) {
  if (pending.closed) {
    throw new Error(
      "[sri4node-attachments] the S3 changes of this database transaction are already being finalized"
    );
  }
  pending.active = (pending.active ?? 0) + 1;
  let left = false;
  return () => {
    if (left) {
      return;
    }
    left = true;
    pending.active = /** @type {number} */ (pending.active) - 1;
    if (pending.active === 0) {
      (pending.whenIdle ?? []).splice(0).forEach((resolve) => resolve());
    }
  };
}

/**
 * Waits until no request of the transaction is working on S3 anymore (see enterS3Work), so all
 * of their changes are registered before they are finalized.
 * @param {TPendingTx} pending
 */
async function waitUntilIdle(pending) {
  if (!pending.active) {
    return;
  }
  await new Promise((resolve) => {
    pending.whenIdle = [...(pending.whenIdle ?? []), resolve];
  });
}

/**
 * Registers a pending S3 change of a transaction (see enterS3Work: only while working on S3).
 * @param {TPendingTx} pending
 * @param {TPendingS3Change} change
 */
function registerS3Change(pending, change) {
  pending.changes.push(change);
}

/**
 * After an undo outside the finalization (see undoRenames), hands the state the target got to
 * the latest registered change of the same object, which expects it then (see
 * TPendingS3Change.setExpectedEtag).
 * @param {TPendingTx | undefined} pending
 * @param {string} objectKey bucket and key (see getLockKey)
 * @param {string | null | undefined} etag
 */
function handOverUndoneState(pending, objectKey, etag) {
  if (!pending || etag === undefined) {
    return;
  }
  [...pending.changes]
    .reverse()
    .find((c) => c.target === objectKey)
    ?.setExpectedEtag?.(etag);
}

/**
 * Takes the fence locks of the keys (see above), held until the S3 changes are finalized.
 * @param {TPendingTx} pending
 * @param {string[]} keys
 * @param {number} [timeoutMs] the maximum wait for one lock (PostgreSQL lock_timeout)
 */
async function lockFence(pending, keys, timeoutMs = 60000) {
  for (const key of [...new Set(keys)].sort()) {
    // requests in the same transaction (a batch) share the fence: every caller waits until the
    // lock is really acquired, not only the one that requested it
    let acquisition = pending.fenceKeys.get(key);
    if (!acquisition) {
      // bounded: a fence is only released once its transaction is finalized, a dependency
      // PostgreSQL does not see, so a cycle through it (e.g. with row locks of the application in
      // the waiting transaction) is not detected as a deadlock. The wait fails instead.
      acquisition = pending.fenceConnection.any(
        "SET lock_timeout = $3; SELECT pg_advisory_lock(hashtext($1), hashtext($2))",
        [FENCE_LOCK_NAMESPACE, key, Math.max(0, Math.round(timeoutMs))]
      );
      pending.fenceKeys.set(key, acquisition);
      // a failed acquisition (timeout, deadlock, ...) is not cached: a later caller tries again
      const failed = acquisition;
      failed.catch(() => {
        if (pending.fenceKeys.get(key) === failed) {
          pending.fenceKeys.delete(key);
        }
      });
    }
    // eslint-disable-next-line no-await-in-loop
    await acquisition;
  }
}

/**
 * The outcome of a transaction, from its pg-promise context.
 * @param {any} ctx the pg-promise context of the outermost transaction
 * @param {'errorHandler' | 'afterRequest' | 'watchdog'} trigger
 * @returns {'commit' | 'rollback' | 'running' | string} a string otherwise: unknown (with reason)
 */
function getTxOutcome(ctx, trigger) {
  if (!ctx?.finish) {
    // in the errorHandler hook a running transaction is rolled back by sri4node right after
    return trigger === "errorHandler" ? "rollback" : "running";
  }
  if (ctx.success) {
    return "commit";
  }
  // sri4node rejects the transaction callback with "txRejected" to roll back; a failing
  // ROLLBACK because of a lost connection also ends in a rollback (by the server)
  const reason = ctx.result;
  if (
    reason === "txRejected" ||
    (reason?.query === "rollback" &&
      reason?.message === "Client has encountered a connection error and is not queryable")
  ) {
    return "rollback";
  }
  // e.g. a failing COMMIT: committed or not is unknown
  return `unknown (${reason?.message ?? reason})`;
}

/**
 * Whether the fence locks were held without interruption: a pg client never reconnects, so a
 * fence connection that still answers has kept its session (and its session-level locks).
 * @param {TPendingTx} pending
 * @returns {Promise<boolean>}
 */
async function isFenceIntact(pending) {
  if (pending.fenceLost) {
    return false;
  }
  try {
    await pending.fenceConnection.any("SELECT 1");
  } catch {
    return false;
  }
  return !pending.fenceLost;
}

/**
 * Finalizes the pending S3 changes of a transaction (see above), once.
 * @param {any} tx the transaction of the request (or a nested one)
 * @param {'errorHandler' | 'afterRequest' | 'watchdog'} trigger
 */
async function finalizeTx(tx, trigger) {
  const rootCtx = getRootTxContext(tx);
  return rootCtx ? finalizeTxContext(rootCtx, trigger) : undefined;
}

/**
 * @param {any} rootCtx the pg-promise context of the outermost transaction
 * @param {'errorHandler' | 'afterRequest' | 'watchdog'} trigger
 */
async function finalizeTxContext(rootCtx, trigger) {
  const pendingPromise = pendingS3ChangesByTx.get(rootCtx);
  if (!pendingPromise) {
    return;
  }
  /** @type {TPendingTx} */
  let pending;
  try {
    pending = await pendingPromise;
  } catch {
    return; // no fence connection, so no S3 change was made
  }
  if (pending.finalizing) {
    return pending.finalizing;
  }
  const outcome = getTxOutcome(rootCtx, trigger);
  if (outcome === "running") {
    return;
  }
  pending.finalizing = (async () => {
    clearInterval(pending.watchdog);
    // e.g. the errorHandler of one request of a batch, while another one (same transaction) is
    // still promoting: its changes must be registered before they are taken
    pending.closed = true;
    await waitUntilIdle(pending);
    try {
      if (outcome === "commit") {
        await Promise.all(pending.changes.map((c) => c.onCommit()));
      } else if (outcome === "rollback") {
        // without the fence others may have changed the files since: only a conditional undo
        // can not overwrite their changes
        const fenceIntact = await isFenceIntact(pending);
        // one at a time in reverse order: the same file can have been changed more than once
        const reversed = [...pending.changes].reverse();
        for (const [i, change] of reversed.entries()) {
          if (fenceIntact || change.conditional) {
            // eslint-disable-next-line no-await-in-loop
            const after = await change.onRollback();
            if (after !== undefined && change.target !== undefined) {
              // the previous change of the same target left it as this undo restored it
              reversed
                .slice(i + 1)
                .find((c) => c.target === change.target)
                ?.setExpectedEtag?.(after);
            }
          } else {
            change.onUnknown(
              "the database transaction was rolled back, but the fence connection was lost (other requests may have changed the file since)"
            );
          }
        }
      } else {
        pending.changes.forEach((c) =>
          c.onUnknown(`the outcome of the database transaction is ${outcome}`)
        );
      }
    } finally {
      // the entry is kept (closed, see enterS3Work): a request of the same transaction that
      // starts after the finalization is refused instead of getting a new, unfinalized entry.
      // The WeakMap releases it with the transaction context.
      pending.stopWatchingFence?.();
      try {
        if (pending.fenceLost) {
          throw new Error("fence connection lost");
        }
        await pending.fenceConnection.any("SELECT pg_advisory_unlock_all()");
        pending.fenceConnection.done();
      } catch {
        pending.fenceConnection.done(true); // closing the connection releases its locks
      }
    }
  })();
  return pending.finalizing;
}

/**
 * Wraps a hook so it never throws: a failure is logged by the S3 change handlers themselves.
 * @param {'errorHandler' | 'afterRequest'} hook
 */
function finalizationHook(hook) {
  return async (sriRequest) => {
    try {
      await finalizeTx(sriRequest?.dbT, hook);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[sri4node-attachments] finalizing S3 changes in ${hook} failed`, err);
    }
  };
}

/** property on the custom routes of this module, to bind them to their configuration */
const ROUTE_ID_PROPERTY = "sri4nodeAttachmentsRouteId";

/**
 * sri4node plugin that finalizes the S3 changes after the database transaction has ended (see
 * above). Add it to sriConfig.plugins (it is also returned by the factory as `plugin`). Without
 * it, backups are removed right after the promotion (as before), so S3 changes are not undone
 * when the transaction is rolled back after the handler.
 */
const attachmentsPlugin = {
  uuid: "3f6c1d2e-8a4b-4c7e-9b1a-5d2e6f7a8b9c",
  /**
   * @param {any} sriConfig
   * @param {any} db the sri4node database (pg-promise) for writing
   */
  install(sriConfig, db) {
    if (finalizationStateByConfig.has(sriConfig)) {
      return;
    }
    // a pool of its own on the same database, as large as the sri4node pool (every writing
    // request holds one fence connection until it is finalized)
    const cn = typeof db.$cn === "string" ? { connectionString: db.$cn } : { ...db.$cn };
    const fenceDb = db.$config.pgp({
      ...cn,
      application_name: "sri4node-attachments-fence",
      max: db.$pool?.options?.max ?? 10,
      allowExitOnIdle: true,
    });
    /** @type {TFinalizationState} */
    const state = { fenceDb, routeIds: [] };
    finalizationStateByConfig.set(sriConfig, state);

    (sriConfig.resources || []).forEach((resource) =>
      (resource.customRoutes || []).forEach((route) => {
        const routeId = route?.[ROUTE_ID_PROPERTY];
        if (routeId === undefined) {
          return;
        }
        const existing = finalizationStateByRouteId.get(routeId);
        if (existing && existing !== state) {
          throw new Error(
            "[sri4node-attachments] an attachment route object is used in more than one sri4node configuration: create the routes per configuration"
          );
        }
        finalizationStateByRouteId.set(routeId, state);
        state.routeIds.push(routeId);
      })
    );

    sriConfig.errorHandler = [
      ...(sriConfig.errorHandler || []),
      finalizationHook("errorHandler"),
    ];
    sriConfig.afterRequest = [
      ...(sriConfig.afterRequest || []),
      finalizationHook("afterRequest"),
    ];
  },
  /**
   * @param {any} sriConfig
   */
  async close(sriConfig) {
    const state = finalizationStateByConfig.get(sriConfig);
    if (state) {
      // the routes can be used again in a new configuration (e.g. configure again in tests)
      state.routeIds.forEach((routeId) => {
        if (finalizationStateByRouteId.get(routeId) === state) {
          finalizationStateByRouteId.delete(routeId);
        }
      });
      finalizationStateByConfig.delete(sriConfig);
      await state.fenceDb.$pool.end();
    }
  },
};

/**
 * @param {string} href for example /things/123
 * @returns {string} the last part of the href, which is the key
 */
function hrefToKey(href) {
  const chunks = href.split("/");
  return chunks[chunks.length - 1];
}

/**
 * Cleans up a filename before uploading it to S3.
 * First it is decoded in case it contains any encoded characters (eg %21 -> !).
 * Then any special characters are replaced according to these guidelines: https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-keys.html
 * @param {String} filename
 * @returns {string}
 */
function getSafeFilename(filename) {
  try {
    const decodedFilename = decodeURIComponent(filename);
    return decodedFilename.replace(/[^a-zA-Z0-9\-!_.*'()]/g, "_");
  } catch (error) {
    if (error instanceof URIError) {
      // Decoding probably failed because of the percent character, try again
      return getSafeFilename(filename.replace("%", "_"));
    }
    throw error;
  }
}

/** the state of an S3 object that HEAD and GET answer with 403: missing or not readable */
const FORBIDDEN = Symbol("forbidden");

/** the HTTP headers of the write conditions (see conditionalWrites), by input member */
const CONDITIONAL_HEADERS = /** @type {const} */ ({
  IfMatch: "if-match",
  IfNoneMatch: "if-none-match",
});

/**
 * Makes an S3 client refuse to send a request whose write condition is not in the serialized
 * request. A version of @aws-sdk/client-s3 that does not know a condition member (e.g. If-Match
 * on CopyObject) silently leaves it out: the write would then be unconditional. Checked on every
 * request, so it does not depend on which version is installed (or deduplicated) by the app.
 * @param {any} client an S3Client
 */
function requireConditionalHeaders(client) {
  client.middlewareStack.add(
    (next) => async (args) => {
      const headers = Object.fromEntries(
        Object.entries(args.request?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
      );
      for (const [member, header] of Object.entries(CONDITIONAL_HEADERS)) {
        if (args.input?.[member] !== undefined && headers[header] === undefined) {
          throw new Error(
            `[sri4node-attachments] the installed @aws-sdk/client-s3 does not send ${member} for this command: upgrade it, or disable conditionalWrites`
          );
        }
      }
      return next(args);
    },
    { step: "build", name: "sri4nodeAttachmentsRequireConditionalHeaders", priority: "low" }
  );
}

/**
 * @typedef {import('sri4node')} TSri4Node
 * @typedef {import('sri4node').TSriConfig} TSriConfig
 * @typedef {import('sri4node').TPluginConfig} TPluginConfig
 * @typedef {import('sri4node').TSriRequest} TSriRequest
 * @typedef {import('sri4node').TSriConfig['resources'][0]['customRoutes'][0]} TCustomRoute
 * @typedef {import('sri4node').TNonStreamingCustomRoute} TNonStreamingCustomRoute
 * @typedef {import('sri4node').TStreamingCustomRoute} TStreamingCustomRoute
 * @typedef { import('sri4node').TSriServerInstance['db']} IDatabase
 * @typedef { {
 *  install: (sriConfig: TSriConfig, db: any) => void,
 *  [prop:string]: unknown,
 * } } TSri4NodePluginInstance
 * @typedef { {
 *    endpoint?: string,
 *    s3key: string,
 *    s3region: string,
 *    s3bucket: string,
 *    accessKeyId: string,
 *    s3secret: string,
 *    maxRetries?: number,
 *    maximumFilesizeInMB?: number,
 *    createBucketIfNotExists?: boolean,
 *    handleMultipleUploadsTogether?: boolean,
 *    uploadInSequence?: boolean,
 *    checkFileExistence?: boolean,
 *    conditionalWrites?: boolean,
 *    fenceLockTimeoutMs?: number,
 *    security?: { plugin?: any, abilityPrepend: string, abilityAppend: string },
 * } } TSri4NodeAttachmentUtilsConfig
 *
 * @typedef { (tx: IDatabase, sriRequest: TSriRequest,
 *        att: TMultiPartSingleBodyForAfterUploadHandler | Array<TMultiPartSingleBodyForAfterUploadHandler>) => Promise<void> } TRunAfterUploadFun
 * @typedef { ( tx:any, sriRequest: TSriRequest, key: string, attachmentKey: string ) => Promise<{
 *        $$meta: {
 *          created: string,
 *          modified: string,
 *          permalink: string,
 *        }
 *        href: string;
 *        key: string;
 *        name: string;
 *        contentType: string;
 *        description: string;
 *      }> } TGetAttJsonFun
 * @typedef { ( tx:any, sriRequest: TSriRequest, key: string, filename: string ) => Promise<void> } TCheckDownloadFun
 * @typedef { ( tx:any, sriRequest: TSriRequest) => Promise<Array<[string, string]>> } TGetCacheHeadersFun
 * @typedef { (tx: IDatabase, sriRequest: TSriRequest, resourceKey: string, attachmentKey: string) => Promise<string> } TGetFileNameHandlerFun
 * @typedef { (tx: IDatabase, sriRequest: TSriRequest, resourceKey: string, attachmentKey: string) => Promise<void> } TAfterHandlerFun
 * @typedef { (href: string) => string } TGetResourceForCopyFun
 *
 * @typedef { {
 *    customRouteForUpload: (
 *      runAfterUpload: TRunAfterUploadFun,
 *      getResourceForCopy?: TGetResourceForCopyFun,
 *    ) => TCustomRoute,
 *    customRouteForUploadCopy: (
 *      runAfterUpload: TRunAfterUploadFun,
 *      getResourceForCopy?: TGetResourceForCopyFun,
 *    ) => TCustomRoute,
 *    customRouteForDownload: (
 *      checkDownload?: TCheckDownloadFun,
 *      getCacheHeaders?: TGetCacheHeadersFun
 *    ) => TCustomRoute,
 *    customRouteForDelete: (
 *      getFileNameHandler: TGetFileNameHandlerFun,
 *      afterHandler: TAfterHandlerFun
 *    ) => TCustomRoute,
 *    customRouteForGet: (
 *      getAttJson: TGetAttJsonFun
 *    ) => TCustomRoute,
 *    plugin: TSri4NodePluginInstance,
 * } } TSri4NodeAttachmentUtils
 */

/**
 *
 * @param {TSri4NodeAttachmentUtilsConfig} pluginConfig
 * @param {TSri4Node} sri4node
 * @returns { Promise<TSri4NodeAttachmentUtils> }
 */
async function sri4nodeAttachmentUtilsFactory(pluginConfig, sri4node) {

  const { errorToLogObject } = sri4node;
  const logChannel = /** @type {const} */ ("sri4node-attachments");

  // default configuration
  const fullPluginConfig = {
    endpoint: "",
    s3key: "",
    s3secret: "",
    s3bucket: "",
    s3region: "eu-west-1",
    security: { plugin: undefined, abilityPrepend: "", abilityAppend: "" },
    maxRetries: 3,
    maximumFilesizeInMB: 10,
    createBucketIfNotExists: false,
    handleMultipleUploadsTogether: false,
    checkFileExistence: true,
    uploadInSequence: false,
    conditionalWrites: true,
    fenceLockTimeoutMs: 60000,
    ...pluginConfig,
  };

  function debug(s) {
    sri4node.debug(logChannel, s);
  }

  function errorReq(s) {
    sri4node.debug("error", s);
  }

  function error(s) {
    sri4node.error(s);
  }

  /**
   * Logs a backup as soon as it exists, before its target is changed: the random backup name does
   * not contain the resource key, so after a crash this log line is the only link between them.
   * @param {string} target
   * @param {string} backupFileName
   */
  function logBackupCreated(target, backupFileName) {
    // eslint-disable-next-line no-console
    console.info(
      `[sri4node-attachments] backup of ${target} created as ${backupFileName}, before ${target} is changed`
    );
  }


  /** @type {S3.S3Client | undefined} one client per plugin instance (created on first use) */
  let awss3client;

  /**
   * This method is stateful, as it will cache and return a previously existing client
   * @returns {S3.S3Client} awss3client
   */
  function getAWSS3Client() {
    if (!awss3client) {
      // If accessKeyId and secretAccessKey are provided, use them; otherwise, let the SDK use the default credential provider chain (including IAM roles)
      const credentials =
        fullPluginConfig.s3key && fullPluginConfig.s3secret
          ? {
            accessKeyId: fullPluginConfig.s3key,
            secretAccessKey: fullPluginConfig.s3secret,
          }
          : undefined;

      awss3client = new S3.S3Client({
        endpoint: fullPluginConfig.endpoint, // essential to point to our localstack-on-docker
        apiVersion: "2006-03-01",
        region: fullPluginConfig.s3region,
        maxAttempts: fullPluginConfig.maxRetries,
        credentials,
        forcePathStyle: true, // IMPORTANT cfr. https://qubyte.codes/blog/tip-connecting-to-localstack-s3-using-the-javascript-aws-sdk-v3
      });
      requireConditionalHeaders(awss3client);
    }
    return awss3client;
  }

  /**
   * This method will send a HeadBucketCommand, and wioll return true if it works,
   * and false if any exception occurs.
   *
   * @param {string} bucket
   * @returns
   */
  async function checkBucket(bucket) {
    debug("checking if bucket exists");

    const params = { Bucket: bucket };

    try {
      const awss3 = getAWSS3Client();

      await awss3.send(new S3.HeadBucketCommand(params));
      return true;
    } catch (err) {
      debug(
        `[checkBucket] Checking if S3 bucket '${bucket}' exists failed with the following exception: ${err}`
      );
      return false;
    }
  }

  /**
   * This method will check if the S3 bucket exists.
   * If fullPluginConfig.createBucketIfNotExists it will try to create the bucket if it does not
   * exsist, otherwise only an error will be printed (which is kind of stupid, it should probably
   * throw an exception)
   *
   * @returns {Promise<void>}
   */
  async function checkOrCreateBucket() {
    const exists = await checkBucket(fullPluginConfig.s3bucket);
    if (!exists && !fullPluginConfig.createBucketIfNotExists) {
      const { endpoint, s3bucket, s3region } = fullPluginConfig;
      error({
        msg: "[checkOrCreateBucket] bucket does not exist and createBucketIfNotExists is false",
        endpoint,
        s3bucket,
        s3region,
      });
    }

    if (!exists && fullPluginConfig.createBucketIfNotExists) {
      debug("Creating new bucket");
      try {
        const awss3 = getAWSS3Client();
        const s3cmd = new S3.CreateBucketCommand({
          Bucket: fullPluginConfig.s3bucket,
          ACL: "private",
          CreateBucketConfiguration: {
            LocationConstraint: fullPluginConfig.s3region,
          },
        });
        await awss3.send(s3cmd);
      } catch (err) {
        error({
          msg: "[checkOrCreateBucket] bucket creation failed with error",
          error: errorToLogObject(err),
        });
        throw err;
      }
    }
  }

  /**
   *
   * @param {string} s3filename
   * @returns {Promise<S3.HeadObjectCommandOutput>}
   */
  async function headFromS3(s3filename) {
    debug(`get HEAD for ${s3filename}`);

    const params = { Bucket: fullPluginConfig.s3bucket, Key: s3filename };

    // debug(params);
    const awss3 = getAWSS3Client();
    return await awss3.send(new S3.HeadObjectCommand(params));
  }

  /**
   * Any error currently is silently discarded,
   * so if this method returns null, it means there was a problem
   *
   * @param {string} s3filename
   * @returns {Promise<S3.HeadObjectCommandOutput>}
   */
  async function getFileMeta(s3filename) {
    let data = null;
    try {
      const result = await headFromS3(s3filename);
      data = result;
    } catch (err) {
      // silently discarded ?
      debug(
        `[getFileMeta] problem getting meta from S3 for ${s3filename}: ${err}`
      );
    }
    return data;
  }

  /**
   *
   * @param {TReadableStream} outstream
   * @param {string} filename
   * @returns {Promise<void>}
   * @rejects {number | Error} if S3.send gives reply with http status code, we return the statuscode; else the error instance
   */
  async function downloadFromS3(outstream, filename) {
    const { s3bucket } = fullPluginConfig;

    const params = {
      Bucket: s3bucket,
      Key: filename,
    };

    try {
      let response;
      try {
        const head = await headFromS3(filename);
        if (!head) {
          debug(
            `[downloadFromS3] headFromS3 did not return any result, the file ${filename} does not seem to exist on S3`
          );
          throw new Error("404 Not found");
        }
        const awss3 = getAWSS3Client();

        response = await awss3.send(new S3.GetObjectCommand(params));
      } catch (err) {
        // the client disconnected while HeadObject or GetObject was pending: nobody receives the
        // outcome, so a failure of these calls is not a server error (failures while streaming
        // are classified by the pipeline handling below)
        if (outstream.destroyed || outstream.closed) {
          debug(
            `[downloadFromS3] client disconnected while the S3 request was pending: ${err}`
          );
          throw Object.assign(new Error("client aborted the download"), {
            clientAborted: true,
          });
        }
        throw err;
      }

      // to be able to use transformToWebStream(), nodejs >= 18 is needed!
      //  --> currently use response.Body with incorrect typescript types
      // (see https://stackoverflow.com/a/67373050)
      // const stream = response.Body.transformToWebStream();
      // In nodejs the body is always a Readable (the typescript type also covers browser types)
      const stream = /** @type {import('stream').Readable} */ (response.Body);

      // pipeline destroys all streams on any failure, so outstream.destroyed alone does not
      // tell which side failed: remember whether the client side closed before the S3 source
      // failed (emitted an error or closed before its end). A failing source fails first,
      // outstream is closed afterwards.
      // The client can also have disconnected already while the S3 request was pending: then
      // 'close' has fired before the listener below is registered.
      let outstreamClosed = !!(outstream.destroyed || outstream.closed);
      let sourceFailed = false;
      // Use pipeline with proper cleanup - it handles most edge cases automatically
      try {
        // the response already carries several 'close' listeners (express, compression,
        // sri4node); pipeline adds a few more, which exceeds Node's default limit of 10
        if (typeof outstream.getMaxListeners === "function") {
          outstream.setMaxListeners(Math.max(outstream.getMaxListeners(), 20));
        }
        const onOutstreamClose = () => {
          outstreamClosed = true;
        };
        const onSourceError = () => {
          if (!outstreamClosed) {
            sourceFailed = true;
          }
        };
        const onSourceClose = () => {
          // a premature close (before 'end') is an upstream failure as well
          if (!outstreamClosed && !stream.readableEnded) {
            sourceFailed = true;
          }
        };
        outstream.once("close", onOutstreamClose);
        stream.once("error", onSourceError);
        stream.once("close", onSourceClose);
        try {
          // @ts-ignore - the promisified pipeline typing does not match TReadableStream outstream
          await pipelineAsync(stream, outstream);
        } finally {
          outstream.off("close", onOutstreamClose);
          stream.off("error", onSourceError);
          stream.off("close", onSourceClose);
          stream.on("error", () => {}); // late errors of the destroyed source are irrelevant
          // pipeline does not always destroy the source (e.g. it refuses a destination that was
          // already closed): an unconsumed S3 body keeps its connection busy until S3 closes it
          if (!stream.readableEnded && !stream.destroyed) {
            stream.destroy();
          }
        }
        debug("[downloadFromS3] Finished download of file.");
      } catch (err) {
        // client disconnect: the client side closed before the S3 source failed
        if (outstreamClosed && !sourceFailed) {
          debug("[downloadFromS3] stream closed prematurely");
          throw Object.assign(new Error("client aborted the download"), { clientAborted: true });
        }

        const msg = "[downloadFromS3] error during stream pipeline";
        errorReq({
          msg,
          error: errorToLogObject(err),
        });
        throw new Error(`500 ${msg}`);
      }
    } catch (err) {
      if (err?.clientAborted) {
        throw err; // not a server error, no error logging
      }
      errorReq({
        msg: "[downloadFromS3] the download failed with error",
        error: errorToLogObject(err),
      });
      if (err.$metadata?.httpStatusCode) {
        throw err.$metadata.httpStatusCode;
      } else {
        throw err;
      }
    }
  }

  /**
   * Deletes files from S3, in batches of at most S3_DELETE_MAX_KEYS (the DeleteObjects limit).
   *
   * @param {string[]} filenames
   * @param {{ throwOnErrors?: boolean }} [options] throwOnErrors: throw when an object could not
   *   be deleted (instead of only logging it), for a delete whose success matters
   * @returns {Promise<void>}
   */
  async function deleteFromS3(filenames, { throwOnErrors = false } = {}) {
    const awss3 = getAWSS3Client();

    for (const batch of chunkArray(filenames, S3_DELETE_MAX_KEYS)) {
      const params = {
        Bucket: fullPluginConfig.s3bucket,
        Delete: {
          Objects: batch.map((e) => ({ Key: e })),
        },
      };
      // eslint-disable-next-line no-await-in-loop
      const result = await awss3.send(new S3.DeleteObjectsCommand(params));
      debug(`[deleteFromS3] deleted ${result.Deleted?.length ?? 0} object(s)`);
      // DeleteObjects does not fail when single keys could not be deleted: log them, otherwise
      // the files are left behind unnoticed
      if (result.Errors?.length) {
        const errors = result.Errors.map(({ Key, Code, Message }) => ({ Key, Code, Message }));
        if (throwOnErrors) {
          // certainly not deleted (S3 reports it per object)
          throw Object.assign(
            new Error(`[deleteFromS3] ${errors.map((e) => `${e.Key}: ${e.Code}`).join(", ")}`),
            { notExecuted: true, errors }
          );
        }
        error({
          msg: `[deleteFromS3] ${result.Errors.length} object(s) could not be deleted and are left behind`,
          errors,
        });
      }
    }
  }

  /**
   * Function that returns the S3 filename given the object that is sent when using
   * the multipart form data for file uploads.
   *
   * @param {TMultiPartSingleBodyForFileUploadsWithFileObj} multiPartSingleBodyWithFileObj
   * @returns {string}
   */
  function getS3FileNameByMultiPartBody(multiPartSingleBodyWithFileObj) {
    return `${hrefToKey(multiPartSingleBodyWithFileObj.resource.href)}-${
      multiPartSingleBodyWithFileObj.fileObj.filename
    }`; /// get filename from json for upload
  }

  /**
   * Function that returns the S3 filename given the sriRequest object
   * and the attachment filename. (the resource key is needed from sriRequest)
   *
   *
   *
   * @param {TSriRequest} sriRequest
   * @param {string} filename
   * @returns {string}
   */
  function getS3FileNameBySriRequestAndAttachmentFilename(
    sriRequest,
    filename
  ) {
    // get name from the DB(the getFileName fn) for delete
    return `${sriRequest.params.key}-${filename}`;
  }

  /**
   * Function that returns the S3 filename given the attachment href.
   *
   * /myThings/<resourceKey>/attachments/<attachmentName>) will become
   * <resourceKey>-<attachmentName>
   *
   * @param {string} href
   * @returns {string}
   */
  function getS3FileNameByHref(href) {
    // for the copy
    const spl = href.split("/");
    const attInd = spl.indexOf("attachments");
    return `${spl[attInd - 1]}-${spl[attInd + 1]}`;
  }

  /**
   *
   * @param {Array<TMultiPartSingleBodyForFileUploadsWithFileObj>} files
   * @param {TSriRequest} sriRequest
   */
  async function checkExistence(files, sriRequest) {
    // eslint-disable-next-line no-restricted-syntax
    for (const fileWithJson of files) {
      // debug(params);
      const { fileObj } = fileWithJson;
      // eslint-disable-next-line no-await-in-loop
      const head = await getFileMeta(
        getS3FileNameByMultiPartBody(fileWithJson)
      );
      // debug(head);

      if (
        head &&
        head.Metadata &&
        head.Metadata.attachmentkey !== fileWithJson.attachment.key
      ) {
        throw new sriRequest.SriError({
          status: 409,
          errors: [
            {
              code: "file.already.exists",
              type: "ERROR",
              message: `${fileObj.filename} already exists for this resource. Filename has to be unique per resource. To overwrite provide the existing file key.`,
            },
          ],
        });
      }
    }
  }

  /**
   *
   * @param {string} filename
   * @returns {string}
   */
  function getTmpFilename(filename) {
    return `${uuidv4()}-${shortenFilenameForTmp(filename)}.tmp`;
  }

  /**
   * @typedef { { IfMatch?: string, IfNoneMatch?: '*' } } TS3WriteCondition
   *  a condition on the current state of the destination, evaluated atomically by S3 (412
   *  Precondition Failed otherwise, see isS3ConditionFailedError)
   */

  /**
   * The condition to send, or none when conditional writes are disabled (see conditionalWrites).
   * @param {TS3WriteCondition | undefined} condition
   * @returns {TS3WriteCondition}
   */
  function writeCondition(condition) {
    return fullPluginConfig.conditionalWrites && condition ? condition : {};
  }

  /**
   *
   * @param {string} destinationFileName
   * @param {string} sourceFileName
   * @param {string} attachmentKey
   * @param {TS3WriteCondition} [condition]
   * @returns {Promise<S3.CopyObjectCommandOutput>}
   */
  async function copyFile(destinationFileName, sourceFileName, attachmentKey, condition) {
    const awss3 = getAWSS3Client();
    const params = {
      Bucket: fullPluginConfig.s3bucket,
      Key: destinationFileName,
      ACL: "bucket-owner-full-control",
      CopySource: encodeURI(`/${fullPluginConfig.s3bucket}/${sourceFileName}`),
      MetadataDirective: "REPLACE",
      TaggingDirective: "COPY",
      Metadata: { attachmentkey: attachmentKey },
      ...writeCondition(condition),
    };

    return await awss3.send(new S3.CopyObjectCommand(params));
  }

  /**
   * Copy a file on S3, keeping its metadata (used for backups and restores).
   *
   * @param {string} destinationFileName
   * @param {string} sourceFileName
   * @param {TS3WriteCondition} [condition]
   */
  async function copyFileKeepMetadata(destinationFileName, sourceFileName, condition) {
    const awss3 = getAWSS3Client();
    return await awss3.send(
      new S3.CopyObjectCommand({
        Bucket: fullPluginConfig.s3bucket,
        Key: destinationFileName,
        ACL: "bucket-owner-full-control",
        CopySource: encodeURI(`/${fullPluginConfig.s3bucket}/${sourceFileName}`),
        MetadataDirective: "COPY",
        TaggingDirective: "COPY",
        ...writeCondition(condition),
      })
    );
  }

  /**
   * Deletes one file on S3, only when it still has the given ETag (when conditional writes are
   * enabled, see conditionalWrites).
   * @param {string} s3filename
   * @param {string} etag
   */
  async function deleteFromS3IfMatch(s3filename, etag) {
    if (!fullPluginConfig.conditionalWrites) {
      await deleteFromS3([s3filename], { throwOnErrors: true });
      return;
    }
    const awss3 = getAWSS3Client();
    await awss3.send(
      new S3.DeleteObjectCommand({
        Bucket: fullPluginConfig.s3bucket,
        Key: s3filename,
        IfMatch: etag,
      })
    );
  }

  /**
   * Is this an S3 error that proves a conditional write was not executed? Only when the SDK made
   * one attempt: it retries with the same condition, so a retry of a write that was executed but
   * whose response was lost (e.g. a timeout) fails on its own result.
   * @param {any} err
   * @returns {boolean}
   */
  function isS3WriteCertainlyRefused(err) {
    return isS3ConditionFailedError(err) && err?.$metadata?.attempts === 1;
  }

  /**
   * Is this an S3 error of a refused condition? 412: the condition does not hold, 409: a
   * concurrent conditional write on the same object. See isS3WriteCertainlyRefused.
   * @param {any} err
   * @returns {boolean}
   */
  function isS3ConditionFailedError(err) {
    return (
      [409, 412].includes(err?.$metadata?.httpStatusCode) ||
      err?.name === "PreconditionFailed" ||
      err?.name === "ConditionalRequestConflict"
    );
  }

  /**
   * Is this an S3 error that proves the object does not exist?
   * @param {any} err
   * @returns {boolean}
   */
  function isS3NotFoundError(err) {
    return (
      err?.$metadata?.httpStatusCode === 404 ||
      err?.name === "NotFound" ||
      err?.name === "NoSuchKey" ||
      err?.Code === "NoSuchKey"
    );
  }

  /**
   * Returns the ETag of a file on S3 (so whether it exists). Unlike getFileMeta, unexpected errors
   * are thrown.
   *
   * A 403 does not tell whether the object exists: without the s3:ListBucket permission S3
   * answers a HEAD of a missing object with 403 instead of 404, but an existing object that
   * denies s3:GetObject gives 403 as well. Then undefined (unknown) is returned and the caller
   * must establish existence otherwise.
   *
   * @param {string} s3filename
   * @returns {Promise<string | null | undefined>} the ETag, null: does not exist, undefined: unknown
   */
  async function headEtag(s3filename) {
    try {
      return /** @type {string} */ ((await headFromS3(s3filename)).ETag);
    } catch (err) {
      if (isS3NotFoundError(err)) {
        return null;
      }
      if (
        err?.$metadata?.httpStatusCode === 403 ||
        err?.name === "Forbidden"
      ) {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Deletes files from S3, only logging a failure (used during cleanup).
   *
   * @param {string[]} filenames
   * @param {string} msg
   */
  async function deleteFromS3Logged(filenames, msg) {
    if (!filenames.length) {
      return;
    }
    try {
      await deleteFromS3(filenames);
    } catch (err) {
      error({ msg, filenames, error: errorToLogObject(err) });
    }
  }

  /**
   * Waits for all promises to settle (so nothing is still running afterwards) and throws the
   * first rejection reason, if any.
   *
   * @param {Array<Promise<any>>} promises
   */
  async function settleAllOrThrow(promises) {
    const results = await Promise.allSettled(promises);
    const failed = results.find((r) => r.status === "rejected");
    if (failed) {
      throw /** @type {PromiseRejectedResult} */ (failed).reason;
    }
  }

  /**
   *
   * @param {import('stream').Readable} fileStream
   * @param {string} tmpFileName
   * @returns {Promise<import("@aws-sdk/client-s3").CompleteMultipartUploadCommandOutput | import("@aws-sdk/client-s3").AbortMultipartUploadCommandOutput>}
   */
  async function handleFileUpload(fileStream, tmpFileName) {
    const awss3 = getAWSS3Client();

    debug(`Uploading file ${tmpFileName}`);
    const params = {
      Bucket: fullPluginConfig.s3bucket,
      Key: tmpFileName,
      ACL: "bucket-owner-full-control",
      Body: fileStream,
    }; // , Metadata: { "attachmentkey": fileWithJson.attachment.key }

    return await new Upload({ client: awss3, params }).done();
  }

  /**
   *
   * @param {IDatabase} tx
   * @param {TSriRequest} sriRequest
   * @param {import('stream').Readable} stream
   * @param {boolean} isRetry
   */
  async function handleFileDownload(tx, sriRequest, stream, isRetry) {
    const { filename } = sriRequest.params;
    const safeFilename = getSafeFilename(filename);
    const remoteFilename = `${sriRequest.params.key}-${
      isRetry ? filename : safeFilename
    }`;
    try {
      await downloadFromS3(stream, remoteFilename);
    } catch (err) {
      if (err === 404) {
        if (isRetry || filename === safeFilename) {
          throw new sriRequest.SriError({
            status: 404,
            errors: [
              {
                code: "file.not.found",
                type: "ERROR",
                message: `Unable to find file [${filename}]`,
              },
            ],
          });
        }
        // Retry with the original filename if there's a difference
        await handleFileDownload(tx, sriRequest, stream, true);
      } else if (err?.clientAborted) {
        // 499: sri4node treats this as a client abort (debug logging only) instead of an error
        throw new sriRequest.SriError({
          status: 499,
          errors: [
            {
              code: "download.aborted",
              type: "ERROR",
              message: "client aborted the download",
            },
          ],
        });
      } else {
        throw new sriRequest.SriError({
          status: 500,
          errors: [
            {
              code: "download.failed",
              type: "ERROR",
              message: "unable to download the file",
            },
          ],
        });
      }
    }
  }

  /**
   * Deletes the file of an attachment. With the plugin installed, a backup is kept until the
   * database transaction is committed, so the file can be restored when it is rolled back (see
   * attachmentsPlugin).
   * The caller must hold the lock on the file (see lockS3Objects).
   *
   * @param {TPendingTx | undefined} pendingTx see lockS3Objects
   * @param {TSriRequest} sriRequest
   * @param {string} filename
   * @returns {Promise<void>}
   */
  async function handleFileDelete(pendingTx, sriRequest, filename) {
    const remoteFilename = getS3FileNameBySriRequestAndAttachmentFilename(
      sriRequest,
      filename
    );
    const deleteFailed = (err) => {
      errorReq({
        msg: `Unable to delete file [${remoteFilename}]`,
        error: errorToLogObject(err),
      });
      return new sriRequest.SriError({
        status: 500,
        errors: [
          {
            code: "delete.failed",
            type: "ERROR",
            message: `Unable to delete file [${remoteFilename}]`,
          },
        ],
      });
    };

    // the state of the file (a 403 on the HEAD, without s3:ListBucket, is resolved by a GET, see
    // getEtagState). The delete is conditional on its ETag: a delete that reports an error (e.g. a
    // timeout) and is executed by S3 later then can not remove newer content of another request.
    let state = await getEtagState(remoteFilename);
    if (state === undefined && fullPluginConfig.conditionalWrites) {
      // an unconditional delete could remove a file someone else created in the meantime
      throw deleteFailed(new Error(`the state of ${remoteFilename} on S3 is unknown`));
    }
    if (state === FORBIDDEN && pendingTx) {
      // missing (without s3:ListBucket S3 answers 403 for a missing file) or not readable. It can
      // not be backed up, so a delete could not be undone when the database transaction is rolled
      // back: it is left as is, and the attachment is deleted (most likely the file is missing
      // anyway). Logged, so a file that exists but is not readable can be removed by hand.
      error({
        msg: `[handleFileDelete] ${remoteFilename} is missing or not readable (403 on HEAD and GET): it is not deleted on S3, as it can not be backed up (grant s3:ListBucket to tell a missing file apart); remove it by hand if it exists`,
      });
      return;
    }
    /** @type {string | undefined} */
    let backupFileName;
    /** @type {TS3Change | undefined} */
    let change;
    // FORBIDDEN (missing, or not readable): it can not be backed up, see below
    if (pendingTx && state !== null && state !== FORBIDDEN) {
      backupFileName = getTmpFilename(`backup-${filename}`);
      try {
        await copyFileKeepMetadata(backupFileName, remoteFilename);
        logBackupCreated(remoteFilename, backupFileName);
      } catch (err) {
        if (!isS3NotFoundError(err)) {
          await deleteFromS3Logged(
            [backupFileName],
            `[handleFileDelete] removing backup ${backupFileName} failed`
          );
          throw deleteFailed(err);
        }
        // gone in the meantime: nothing to delete (a delete could remove a file someone else
        // created right after)
        backupFileName = undefined;
        state = null;
      }
      if (backupFileName) {
        // registered before the delete as uncertain: a delete that reports an error (e.g. a
        // timeout) may still be executed by S3 later
        change = {
          target: remoteFilename,
          backupFileName,
          originalEtag: typeof state === "string" ? state : undefined,
          expectedEtag: null,
          uncertain: true,
        };
        registerS3Change(pendingTx, pendingS3Change(change));
      }
    }

    debug(`Deleting file ${remoteFilename}`);
    try {
      if (typeof state === "string") {
        await deleteFromS3IfMatch(remoteFilename, state);
      } else if (state !== null) {
        // FORBIDDEN (only without the plugin, see above): most likely missing (without
        // s3:ListBucket), but it may exist and not be readable; deleted anyway (no-op when
        // missing) so it is not left behind
        // undefined: conditional writes are disabled
        if (state === FORBIDDEN) {
          debug(`[handleFileDelete] ${remoteFilename} is missing or not readable: deleted without backup`);
        }
        await deleteFromS3([remoteFilename], { throwOnErrors: true });
      }
      // null: known to be absent, nothing to delete (a delete could remove a file someone else
      // created in the meantime)
      if (change) {
        change.uncertain = false;
      }
    } catch (err) {
      if (change && (isS3WriteCertainlyRefused(err) || err?.notExecuted)) {
        // certainly not executed: a rollback must not restore the file (someone else may delete
        // it afterwards), only remove the backup
        change.uncertain = false;
        change.notExecuted = true;
      }
      throw deleteFailed(err);
    }
  }


  /**
   * Calls the security server to verify if a specified ability is allowed on the specified attachments.
   * If the request is allowed by security, this function will return true. In case it is not allowed,
   * an SriError will be thrown by the security plugin (could be a 403 or a redirect to a login page).
   * @param {IDatabase} tx
   * @param {TSriRequest} sriRequest
   * @param {string} ability
   * @param {Set<string>} resources
   * @returns
   */
  async function checkSecurityForResources(tx, sriRequest, ability, resources) {
    if (!resources.size) {
      return;
    }

    // allow everything if no security plugin has been configured
    if (!fullPluginConfig.security || !fullPluginConfig.security.plugin) {
      return;
    }

    const security = fullPluginConfig.security.plugin;
    let attAbility = ability;
    if (fullPluginConfig.security.abilityPrepend) {
      attAbility = fullPluginConfig.security.abilityPrepend + attAbility;
    }
    if (fullPluginConfig.security.abilityAppend) {
      attAbility += fullPluginConfig.security.abilityAppend;
    }
    const elementsToCheck = [...resources].map((resource) => ({ permalink: resource }));
    await security.check(tx, sriRequest, elementsToCheck, attAbility);
  }

  /**
   * It checks through all the attachments in the bodyJson if they have a fileHref. If they do,
   * it will copy that existing file to the current attachment. If the fileHref is not present,
   * nothing will be done.
   *
   * I think this is both used in customRouteForUpload and customRouteForUploadCopy, because
   * then copies are also supported in the multi-part upload body? But if this is the case,
   * you could wonder why we also need a separate customRouteForUploadCopy?
   *
   * As in so many functions, this function will also return a modified version of the bodyJson.
   * And it can also throw an SriError, both when something is not right with the data, but also
   * when the security check fails.
   *
   * The caller must hold the locks on both the sources and the destinations before calling this
   * (see getS3FileNamesReadOrWrittenByBodies and lockS3Objects), otherwise a source could be read
   * while another request has temporarily promoted content to it that is rolled back later.
   *
   * @param {IDatabase} tx
   * @param {TSriRequest} sriRequest
   * @param {Array<TBodyForFileCopy>} toCopy
   * @param {(href: string) => string} getResourceHrefByAttachmentHref translates the href of the
   *    attachment to the resource href
   * @throws {SriError}
   * @returns {Promise<Array<TMultiPartSingleBodyForFileUploadsWithFileObj & TBodyForFileCopy>>}
   */
  async function copyAttachments(
    tx,
    sriRequest,
    toCopy,
    getResourceHrefByAttachmentHref
  ) {
    if (toCopy.length === 0) {
      return [];
    }
    sriRequest.logDebug(logChannel, "copy attachments");
    const resources = new Set(
      toCopy.map((body) => getResourceHrefByAttachmentHref(body.fileHref))
    );

    /** @type { Array<TMultiPartSingleBodyForFileUploadsWithFileObj & TBodyForFileCopy> } */
    const toCopyWithFileObj = toCopy.map((body) => {
      // if body.file is not present, take the filename of the attachment we are copying
      const filename =
        body.file !== undefined ? body.file : body.fileHref.split("/").pop();
      return {
        ...body,
        fileObj: {
          tmpFileName: getTmpFilename(filename),
          filename,
          mimetype: mime.contentType(filename),
        },
      };
    });

    // might throw an SriError!
    await checkSecurityForResources(tx, sriRequest, "read", resources);

    const promises = toCopy.map((body) =>
      getFileMeta(getS3FileNameByHref(body.fileHref))
    );
    const results = await Promise.all(promises);

    // Set meta fields and handle not found files
    const toCopyWithFileObjFiltered = toCopyWithFileObj.filter(
      (tcwfo, index) => {
        const meta = results[index];
        if (meta) {
          const fileObj = tcwfo.fileObj;
          fileObj.hash = meta.ETag;
          fileObj.size = meta.ContentLength;
          return true;
        }

        if (tcwfo.ignoreNotFound) {
          return false;
        }

        throw new sriRequest.SriError({
          status: 409,
          errors: [
            {
              code: "file.to.copy.not.found",
              type: "ERROR",
              message: "One or more of the files to copy can not be found",
            },
          ],
        });
      }
    );

    const copyPromises = toCopyWithFileObjFiltered.map((body) =>
      copyFile(
        body.fileObj.tmpFileName,
        getS3FileNameByHref(body.fileHref),
        body.attachment.key
      )
    );

    const copyResults = await Promise.allSettled(copyPromises);
    const failedCopy = copyResults.find((r) => r.status === "rejected");
    if (failedCopy) {
      // remove all attempted tmp copies, nobody else knows about them: also the rejected ones,
      // a copy can have been executed by S3 while its response failed (e.g. a timeout).
      // The tmp names are unique for this request and deleting a nonexistent key is safe.
      const copiedTmpFiles = toCopyWithFileObjFiltered.map(
        (body) => body.fileObj.tmpFileName
      );
      await deleteFromS3Logged(copiedTmpFiles, "[copyAttachments] cleanup of tmp copies failed");
      throw /** @type {PromiseRejectedResult} */ (failedCopy).reason;
    }

    return toCopyWithFileObjFiltered;
  }

  /**
   * Calls checkSecurityForResources, which calls the security server to verify if a specified ability
   * is allowed on the specified attachments.
   * If the request is allowed by security, this function will return true. In case it is not allowed,
   * an SriError will be thrown by the security plugin (could be a 403 or a redirect to a login page).
   * @param {IDatabase} tx
   * @param {TSriRequest} sriRequest
   * @param {Array<TMultiPartSingleBodyForFileUploads>} bodyJson
   * @param {string} ability
   * @returns {Promise<true>}
   */
  async function checkSecurity(tx, sriRequest, bodyJson, ability) {
    const resources = new Set();
    if (bodyJson) {
      bodyJson.forEach((e) => {
        resources.add(e.resource.href);
      });
    } else {
      resources.add(`${sriRequest.sriType}/${sriRequest.params.key}`);
    }

    if (fullPluginConfig.security.plugin) {
      await checkSecurityForResources(tx, sriRequest, ability, resources);
    }
    return true;
  }

  /**
   * Will throw an SriError if the file is not present in the bodyJson.
   *
   * @param {TFileObj} file
   * @param {Array<TMultiPartSingleBodyForFileUploads>} bodyJson
   * @param {TSriRequest} sriRequest
   * @throws {SriError}
   */
  function checkBodyJsonForFile(file, bodyJson, sriRequest) {
    if (!bodyJson.some((e) => e.file === file.filename)) {
      throw new sriRequest.SriError({
        status: 409,
        errors: [
          {
            code: "body.incomplete",
            type: "ERROR",
            message: `${file.filename} needs an accompanying json object in the BODY array.`,
          },
        ],
      });
    }
  }

  /**
   * Given the 'body' part (an array) of the multipart post message,
   * this function will check if each of the files are present in the attachmentsRcvd.
   *
   * If all files are present, the function will return the bodyJson with the fileObj added to each.
   *
   * @param {Array<TMultiPartSingleBodyForFileUploads>} listOfUploadedFiles
   * @param {TSriRequest} sriRequest
   * @param {Array<TFileObj>} attachmentsRcvd
   * @throws {SriError}
   * @returns {Array<TMultiPartSingleBodyForFileUploads & {fileObj: TFileObj}>}
   */
  function checkIfUploadedMetaDataMatchesUploadedAttachmentsAndGenerateAttachmentsListWithFileObj(
    listOfUploadedFiles,
    sriRequest,
    attachmentsRcvd
  ) {
    // check if all attachments in attachmentsRcvd are defined in listOfUploadedFiles
    attachmentsRcvd.forEach((file) =>
      checkBodyJsonForFile(file, listOfUploadedFiles, sriRequest)
    );

    // check if all attachments in JSON body are defined in attachmentsRcvd
    return listOfUploadedFiles
      .map((att) => {
        if (att.file === undefined) {
          return;
        }
        const fileObj = attachmentsRcvd.find(
          (attf) => attf.filename === att.file
        );

        if (att.fileHref) {
          if (fileObj !== undefined) {
            // an attachments specification with both an uploaded file and and a href for
            // attachment copy is invalid !
            throw new sriRequest.SriError({
              status: 400,
              errors: [
                {
                  code: "upload.and.copy.mix",
                  type: "ERROR",
                  message:
                    "an attachment json needs to have either a file or an urlToCopy",
                },
              ],
            });
          }
        } else {
          if (fileObj === undefined) {
            throw new sriRequest.SriError({
              status: 409,
              errors: [
                {
                  code: "missing.file",
                  type: "ERROR",
                  message: `file ${att.file} was expected but not found`,
                },
              ],
            });
          }

          // add fileObj
          return { ...att, fileObj };
        }
      })
      .filter((e) => e !== undefined);
  }

  /**
   * THIS FUNCTION DOES A FEW CHECKS and throw an SriError if something is wrong.
   * It validate the body part of the multipart post message for uploading files.
   *
   * @param {Array<TMultiPartSingleBodyForFileUploads>} bodyJson
   * @param {TSriRequest} sriRequest
   * @throws {SriError}
   * @returns {void}
   */
  function validateUploadMultipartBody(bodyJson, sriRequest) {
    if (bodyJson.some((e) => !e.attachment)) {
      throw new sriRequest.SriError({
        status: 400,
        errors: [
          {
            code: "missing.json.body.attachment",
            type: "ERROR",
            message: 'each json item needs an "attachment"',
          },
        ],
      });
    }

    if (bodyJson.some((e) => !e.attachment.key)) {
      throw new sriRequest.SriError({
        status: 400,
        errors: [
          {
            code: "missing.json.attachment.key",
            type: "ERROR",
            message: "each attachment json needs a key",
          },
        ],
      });
    }
    bodyJson.forEach((att) => {
      if (!att.resource || !att.resource.href) {
        throw new sriRequest.SriError({
          status: 400,
          errors: [
            {
              code: "missing.json.body.resource",
              type: "ERROR",
              message: "each attachment json needs a resource",
            },
          ],
        });
      }
    });
  }

  /**
   * THIS FUNCTION DOES A FEW CHECKS and throw an SriError if something is wrong.
   * It validate the body of the uploadCopy route.
   *
   * It has the same rules as the upload route, but it also checks if the fileHref is present.
   *
   * @param {Array<TBodyForFileCopy>} bodyJson
   * @param {TSriRequest} sriRequest
   * @throws {SriError}
   * @returns {void}
   */
  function validateUploadForCopyBody(bodyJson, sriRequest) {
    validateUploadMultipartBody(bodyJson, sriRequest);

    // and also check if the fileHref is present
    if (bodyJson.some((e) => !e.fileHref)) {
      throw new sriRequest.SriError({
        status: 400,
        errors: [
          {
            code: "missing.json.fileHref",
            type: "ERROR",
            message: "each json item needs a fileHref",
          },
        ],
      });
    }
  }

  /**
   * This function gathers files and meta data via the Busboy library and then
   * uploads the files to a S3 bucket.
   *
   * Receiving files from the request and upload them to S3 are kept in one function to be able to
   * directly stream incoming data to S3 and keep memory usage low.
   *
   * On any failure (failing tmp upload, busboy error, client abort) all tmp files that were
   * (or are still being) uploaded are removed before the error is rethrown.
   * @param {TSriRequest} sriRequest
   * @returns {Promise<{ attachmentsRcvd: Array<TFileObj>, fieldsRcvd: Record<string, any> }>}
   */
  async function receiveFilesAndMetadataFromBusboyAndUploadToS3(sriRequest) {
    /** @type {Array<TFileObj>} */
    const attachmentsRcvd = [];
    const fieldsRcvd = {};
    /** @type {Array<Promise<TFileObj>>} */
    const tmpUploads = [];

    // rejects as soon as one tmp upload fails, so we stop waiting for busboy 'close'
    /** @type {(err: unknown) => void} */
    let rejectOnUploadError = () => {};
    let uploadErrorSignalled = false;
    const uploadFailed = new Promise((_resolve, reject) => {
      rejectOnUploadError = reject;
    });
    uploadFailed.catch(() => {}); // avoid unhandled rejection when nobody awaits it

    // NOTE: no explicit busBoy 'error' listener needed: pEvent(busBoy, "close") below also
    // listens for 'error' (default rejectionEvents) until busboy closes, also when
    // uploadFailed wins the race.

    // sri4node pipes the http request into a PassThrough (inStream) and destroys it when the
    // client aborts (pipe() itself does not propagate that). Destroy busboy then as well, so it
    // emits 'error' (also on the active file stream) instead of waiting forever.
    const inStream = sriRequest.inStream;
    const onInStreamAbort = () => {
      if (!inStream.readableEnded && !sriRequest.busBoy.destroyed) {
        sriRequest.busBoy.destroy(
          new sriRequest.SriError({
            status: 499,
            errors: [
              {
                code: "upload.aborted",
                type: "ERROR",
                message: "client aborted the upload",
              },
            ],
          })
        );
      }
    };
    inStream?.on("close", onInStreamAbort);
    inStream?.on("error", onInStreamAbort);

    /**
     * Drains a file stream whose content is not needed (anymore). Busboy destroys the active file
     * stream with an error when the client aborts (see onInStreamAbort), so attach an error
     * listener first: an 'error' without listener is an uncaught exception that kills the server.
     * @param {import('stream').Readable | undefined} fileStream
     */
    const discardFileStream = (fileStream) => {
      fileStream?.on("error", () => {});
      fileStream?.resume();
    };

    /**
     *
     * @param {TFileObj} fileObj
     * @returns {Promise<TFileObj>}
     */
    async function uploadTmpFile(fileObj) {
      try {
        sriRequest.logDebug(
          logChannel,
          `uploading tmp file ${fileObj.tmpFileName}`
        );
        await handleFileUpload(fileObj.file, fileObj.tmpFileName);
        sriRequest.logDebug(
          logChannel,
          `upload to s3 done for ${fileObj.tmpFileName}`
        );

        const meta = await getFileMeta(fileObj.tmpFileName);
        fileObj.hash = meta.ETag;
        fileObj.size = meta.ContentLength;

        return fileObj;
      } catch (err) {
        sriRequest.logDebug(
          logChannel,
          `uploading tmp file ${fileObj.tmpFileName} failed`
        );
        // consume the rest of this part, otherwise busboy never continues / emits 'close'
        discardFileStream(fileObj.file);
        if (!uploadErrorSignalled) {
          uploadErrorSignalled = true;
          rejectOnUploadError(err);
        }
        throw err;
      }
    }

    sriRequest.busBoy.on(
      "file",
      (fieldname, fileStream, { filename, encoding, mimeType }) => {
        const safeFilename = getSafeFilename(filename);

        sriRequest.logDebug(
          logChannel,
          `BUSBOY File [${fieldname}]: filename: ${safeFilename}, encoding: ${encoding}, mimetype: ${mimeType}`
        );

        /** @type {TFileObj} */
        const fileObj = {
          filename: safeFilename,
          originalFilename: filename,
          mimetype: mimeType,
          file: fileStream,
          fields: {},
          tmpFileName: getTmpFilename(safeFilename),
        };

        // register BEFORE starting the upload, so cleanup always knows the tmp name
        attachmentsRcvd.push(fileObj);

        const p = uploadTmpFile(fileObj);
        p.catch(() => {}); // handled later via allSettled; prevents 'unhandled rejection'
        tmpUploads.push(p);
      }
    );

    sriRequest.busBoy.on("field", (fieldname, val, _info) => {
      sriRequest.logDebug(
        logChannel,
        `BUSBOY Field [${fieldname}]: value: ${val}`
      );
      fieldsRcvd[fieldname] = val;
    });

    try {
      // wait until busboy is done (rejects on busboy 'error'), or until an upload fails
      await Promise.race([pEvent(sriRequest.busBoy, "close"), uploadFailed]);
      sriRequest.logDebug(logChannel, "busBoy is done");

      // wait for ALL uploads, so no upload can finish after a cleanup
      const results = await Promise.allSettled(tmpUploads);
      const failed = results.find((r) => r.status === "rejected");
      if (failed) {
        throw /** @type {PromiseRejectedResult} */ (failed).reason;
      }
      sriRequest.logDebug(logChannel, "tmp uploads done");
    } catch (err) {
      // drain any remaining file parts so the request can finish
      sriRequest.busBoy.removeAllListeners("file");
      sriRequest.busBoy.on("file", (_name, s) => discardFileStream(s));

      // make sure no upload is still running before cleaning up
      await Promise.allSettled(tmpUploads);

      const tmpFileNames = attachmentsRcvd
        .map((a) => a.tmpFileName)
        .filter(Boolean);
      if (tmpFileNames.length) {
        try {
          await deleteFromS3(tmpFileNames);
          sriRequest.logDebug(
            logChannel,
            `[receiveFiles] cleaned up ${tmpFileNames.join(" & ")}`
          );
        } catch (cleanupErr) {
          errorReq({
            msg: "[receiveFiles] cleanup of tmp files failed",
            tmpFileNames,
            error: errorToLogObject(cleanupErr),
          });
        }
      }
      throw err;
    } finally {
      inStream?.off("close", onInStreamAbort);
      // keep a no-op 'error' listener: sri4node may still destroy inStream with an error later
      inStream?.on("error", () => {});
      inStream?.off("error", onInStreamAbort);
    }

    return { attachmentsRcvd, fieldsRcvd };
  }

  /**
   *
   * @param {*} fullPluginConfig
   * @param {TSriRequest} sriRequest
   * @param {TRunAfterUploadFun} runAfterUpload
   * @param {Array<TMultiPartSingleBodyForFileUploadsWithFileObj>} fileArrayWithFileObj
   */
  async function applyRunAfterUploadFun(
    fullPluginConfig,
    sriRequest,
    runAfterUpload,
    fileArrayWithFileObj
  ) {
    const logException = (ex, json) => {
      sriRequest.logDebug(logChannel, "handlefile failed");
      sriRequest.logDebug(logChannel, JSON.stringify(json, null, 2));
      sriRequest.logDebug(logChannel, ex);
    };
    // The runAfterUpload functions expect the 'file' property in the file object to be an object.
    // This is contrary to the upload object where the 'file' property is the filename. Therefore
    // internally 'file' remains the filename and extra information is stored in the 'fileObj'
    // property.
    // ==> To keep the external interface the same for now, we need to transform the
    // file information object.
    // The old interface also used to pass file.resource.key. Also add this for backwards compability.
    /** @typedef {Array<TMultiPartSingleBodyForAfterUploadHandler>} */
    const fileArrayWithFileObjForUploadHandler = fileArrayWithFileObj.map(
      (e) => ({
        ...e,
        file: e.fileObj,
        resource: { ...e.resource, key: hrefToKey(e.resource.href) },
      })
    );
    if (!fullPluginConfig.handleMultipleUploadsTogether) {
      if (fullPluginConfig.uploadInSequence) {
        // For example Persons Api which uses an sri4node as a proxy for its attachments files
        // should be sequentially uploaded
        for (const file of fileArrayWithFileObjForUploadHandler) {
          // eslint-disable-next-line no-await-in-loop
          try {
            await runAfterUpload(sriRequest.dbT, sriRequest, file);
            debug("handleFile success");
          } catch (ex) {
            logException(ex, file);
            throw ex;
          }
        }
      } else {
        const uploadPromises = fileArrayWithFileObjForUploadHandler.map(
          (file) =>
            (async () => {
              try {
                await runAfterUpload(sriRequest.dbT, sriRequest, file);
                debug("handleFile success");
              } catch (ex) {
                logException(ex, file);
                throw ex;
              }
            })()
        );
        await Promise.all(uploadPromises);
      }
    } else {
      try {
        await runAfterUpload(
          sriRequest.dbT,
          sriRequest,
          fileArrayWithFileObjForUploadHandler
        );
        debug("handleFile success");
      } catch (ex) {
        logException(ex, fileArrayWithFileObjForUploadHandler);
        throw ex;
      }
    }
  }

  /**
   *
   * @param {*} body
   * @param {TSriRequest} sriRequest
   */
  function throwErrorWhenBodyIsMissing(body, sriRequest) {
    if (body === undefined) {
      throw new sriRequest.SriError({
        status: 409,
        errors: [
          {
            code: "missing.body",
            type: "ERROR",
            message: "Body is required.",
          },
        ],
      });
    }
  }

  let warnedNoFinalization = false;

  /**
   * Takes a transaction-scoped PostgreSQL advisory lock per S3 object. The locks are held until
   * the transaction of the request ends, so the existence check/backup/promotion/rollback
   * sequence of requests (also on other server instances, they share the database) that write
   * the same S3 objects is serialized. With the plugin installed (see attachmentsPlugin), the
   * objects are also fenced until the S3 changes of the request are finalized after the end of
   * the transaction, so another request can only use them after they were committed or undone.
   * Locks are taken in sorted order to avoid deadlocks between requests.
   *
   * @param {string} routeId the id of the calling route (binds it to its configuration)
   * @param {IDatabase} tx
   * @param {string[]} s3filenames
   * @param {TSriRequest} sriRequest
   * Within the transaction the objects are also locked in process (see lockKeysInProcess), until
   * the returned unlock is called: the caller must call it (in a finally) once its S3 work is done
   * and the changes are registered.
   *
   * @returns {Promise<{ pendingTx: TPendingTx | undefined, unlock: () => void }>} pendingTx: the
   *   pending S3 changes of the transaction, or undefined when the plugin is not installed (then
   *   S3 changes are finalized right away)
   */
  async function lockS3Objects(routeId, tx, s3filenames, sriRequest) {
    const keys = s3filenames.map((f) => getLockKey(f));
    if (!keys.length) {
      // nothing on S3 to change (e.g. only file-less attachments): no fence connection needed
      return { pendingTx: undefined, unlock: () => {} };
    }
    let state = finalizationStateByRouteId.get(routeId);
    if (state && !getRootTxContext(tx)) {
      // not a pg-promise transaction (e.g. a custom call of the handler): the outcome can not be
      // followed, so the S3 changes are finalized right away (as without the plugin)
      error({
        msg: "[sri4node-attachments] the handler was called without a pg-promise transaction: S3 changes are not undone when it is rolled back",
      });
      state = undefined;
    }
    if (!state && !warnedNoFinalization) {
      warnedNoFinalization = true;
      error({
        msg: "[sri4node-attachments] the plugin is not in sriConfig.plugins: S3 changes are not undone when the database transaction is rolled back after the handler (add `plugin` of the attachment utils to sriConfig.plugins)",
      });
    }
    // the fence connection is taken before any lock (see attachmentsPlugin)
    const pending = state ? await getPendingTx(state, tx) : undefined;
    // until unlock: the finalization of the transaction waits for the changes of this request
    const leave = pending ? enterS3Work(pending) : () => {};
    try {
      // the fence first: a request then only waits for a transaction lock after it holds the
      // fence of all its keys, so it never waits on a fence while holding a transaction lock.
      // Otherwise a cycle through a fence (released only when its transaction is finalized, which
      // PostgreSQL does not see) could deadlock, e.g. with a batch whose sub-list savepoint was
      // rolled back (that releases its transaction locks, but not its fence).
      if (pending) {
        try {
          await lockFence(pending, keys, fullPluginConfig.fenceLockTimeoutMs);
        } catch (err) {
          if (err?.code === "55P03") {
            // lock_not_available: the lock timeout expired (see lockFence)
            throw new sriRequest.SriError({
              status: 503,
              errors: [
                {
                  code: "file.busy",
                  type: "ERROR",
                  message: `Another request is still changing the file(s): try again later`,
                },
              ],
            });
          }
          throw err;
        }
      }
      await lockKeysInTx(tx, keys);
      const release = await lockKeysInProcess(tx, keys);
      return {
        pendingTx: pending,
        unlock: () => {
          release();
          leave();
        },
      };
    } catch (err) {
      leave();
      throw err;
    }
  }

  /**
   * @param {string} s3filename
   * @returns {string} the key of the advisory lock of an S3 object
   */
  function getLockKey(s3filename) {
    return `${fullPluginConfig.s3bucket}/${s3filename}`;
  }

  /**
   * Returns the ETag of a file on S3, null when it does not exist, undefined when unknown.
   * @param {string} s3filename
   * @returns {Promise<string | null | undefined>}
   */
  async function getEtagOrNull(s3filename) {
    const state = await getEtagState(s3filename);
    // a FORBIDDEN object is absent or not readable: either way there is nothing to compare with
    return state === FORBIDDEN ? null : state;
  }

  /**
   * Like getEtagOrNull, but tells apart a file that HEAD and GET both answer with 403 (FORBIDDEN):
   * it is missing (without s3:ListBucket S3 answers 403 for a missing object) or not readable.
   * @param {string} s3filename
   * @returns {Promise<string | null | undefined | typeof FORBIDDEN>}
   */
  async function getEtagState(s3filename) {
    try {
      return (await headFromS3(s3filename)).ETag;
    } catch (err) {
      if (isS3NotFoundError(err)) {
        return null;
      }
      if (err?.$metadata?.httpStatusCode === 403 || err?.name === "Forbidden") {
        // ambiguous: without s3:ListBucket a missing object gives 403 as well (see headEtag)
        return await getEtagByGet(s3filename);
      }
      return undefined;
    }
  }

  /**
   * Returns the ETag of an object by a GET of its first byte, used when its HEAD is forbidden.
   * Without s3:ListBucket, S3 answers 403 for a missing object (to a HEAD, a GET and the source of
   * a copy alike), so a 403 means: missing, or not readable for the app (FORBIDDEN, see
   * getEtagState).
   * @param {string} s3filename
   * @returns {Promise<string | null | undefined | typeof FORBIDDEN>} the ETag, null: absent,
   *   FORBIDDEN: absent or not readable, undefined: unknown
   */
  async function getEtagByGet(s3filename) {
    const awss3 = getAWSS3Client();
    const get = async (/** @type {string | undefined} */ Range) => {
      const res = await awss3.send(
        new S3.GetObjectCommand({ Bucket: fullPluginConfig.s3bucket, Key: s3filename, Range })
      );
      /** @type {any} */ (res.Body)?.destroy?.();
      return /** @type {string} */ (res.ETag);
    };
    try {
      try {
        return await get("bytes=0-0");
      } catch (err) {
        // an empty object has no first byte
        if (err?.$metadata?.httpStatusCode === 416 || err?.name === "InvalidRange") {
          return await get(undefined);
        }
        throw err;
      }
    } catch (err) {
      if (isS3NotFoundError(err)) {
        return null;
      }
      if (err?.$metadata?.httpStatusCode === 403 || err?.name === "AccessDenied") {
        debug(`[getEtagByGet] ${s3filename} is absent or not readable: ${err?.name}`);
        return FORBIDDEN;
      }
      debug(`[getEtagByGet] the ETag of ${s3filename} is unknown: ${err?.name}`);
      return undefined;
    }
  }

  /**
   * @typedef { {
   *   target: string,
   *   backupFileName?: string,
   *   originalEtag?: string,
   *   expectedEtag: string | null,
   *   uncertain?: boolean,
   *   notExecuted?: boolean,
   * } } TS3Change
   *  originalEtag: the ETag of the target before the change (the backup is a copy, its ETag
   *  differs for a multipart object)
   *  expectedEtag: the ETag of the target after the change (null: the target was deleted)
   *  notExecuted: the change was certainly not executed (refused by S3), only its backup is left
   *  uncertain: the change reported an error, so S3 may still execute it later
   */

  /**
   * Creates a pending S3 change (see attachmentsPlugin): on commit the backup is removed, on
   * rollback the change is undone. The change object can still be updated (uncertain).
   * @param {TS3Change} change
   * @returns {TPendingS3Change}
   */
  function pendingS3Change(change) {
    return {
      onCommit: async () => {
        if (change.backupFileName) {
          await deleteFromS3Logged(
            [change.backupFileName],
            `[finalize] removing backup ${change.backupFileName} after the commit failed`
          );
        }
      },
      onRollback: () => undoS3Change(change),
      conditional: fullPluginConfig.conditionalWrites,
      // the identity of the object, also across attachment utils (buckets) in one transaction
      target: getLockKey(change.target),
      setExpectedEtag: (etag) => {
        change.expectedEtag = etag;
      },
      onUnknown: (situation) =>
        error({
          msg: `[finalize] ${situation}: ${change.target} is left as is${
            change.backupFileName
              ? `, the previous version is kept as ${change.backupFileName}`
              : ""
          }`,
        }),
    };
  }

  /**
   * Undoes an S3 change after its database transaction was rolled back: restores the target from
   * the backup, or removes it when it was new. The fence (see attachmentsPlugin) is still held,
   * so nobody else changed the target in the meantime; the target is only changed when it is
   * still as this change left it (otherwise the change did not happen, e.g. a failed delete).
   *
   * With conditional writes (see conditionalWrites) S3 itself checks that the target is still as
   * this change left it while undoing, so the undo can never overwrite or remove the content of
   * another request (also not when the fence was lost, or between the check and the undo).
   *
   * For an uncertain change (it reported an error, e.g. a timeout) S3 may still execute it after
   * this undo, e.g. a late delete removes the restored file. Its backup is then always kept and
   * logged, so the previous version can be restored by hand.
   * @param {TS3Change} change
   * @returns {Promise<string | null | undefined>} the ETag of the target afterwards (null: absent,
   *   undefined: unknown), see TPendingS3Change
   */
  async function undoS3Change({ target, backupFileName, originalEtag, expectedEtag, uncertain, notExecuted }) {
    const kept = backupFileName
      ? `, the previous version is kept as ${backupFileName}`
      : "";
    if (notExecuted) {
      // nothing to undo; the target is not ours to touch
      if (backupFileName) {
        await deleteFromS3Logged([backupFileName], `[finalize] removing backup ${backupFileName} failed`);
      }
      return undefined;
    }
    const current = await getEtagOrNull(target);
    if (current === undefined || current !== expectedEtag) {
      // the change did not happen (e.g. a failed delete): the target holds the previous version
      // compared with the ETag before the change when known: the one of the backup (a copy)
      // differs for a multipart object
      const unchanged =
        backupFileName &&
        current &&
        current === (originalEtag ?? (await getEtagOrNull(backupFileName)));
      if (unchanged && !uncertain) {
        await deleteFromS3Logged(
          [backupFileName],
          `[finalize] removing backup ${backupFileName} failed`
        );
      } else if (unchanged) {
        error({
          msg: `[finalize] the change of ${target} reported an error and may still be executed by S3 later${kept}`,
        });
      } else {
        error({
          msg: `[finalize] the database transaction was rolled back, but ${target} is not as the request left it (or its state is unknown): it is left as is${kept}`,
        });
        return undefined;
      }
      return current; // the previous version
    }
    /** @type {string | null | undefined} */
    let after;
    try {
      if (backupFileName) {
        const restored = await copyFileKeepMetadata(
          target,
          backupFileName,
          expectedEtag === null ? { IfNoneMatch: "*" } : { IfMatch: expectedEtag }
        );
        after = restored?.CopyObjectResult?.ETag ?? (await getEtagOrNull(target));
      } else {
        await deleteFromS3IfMatch(target, /** @type {string} */ (expectedEtag));
        after = null;
      }
    } catch (err) {
      if (backupFileName && isS3NotFoundError(err) && (await getEtagOrNull(backupFileName)) === null) {
        // the source of the restore is gone (e.g. removed by a cleanup job)
        error({
          msg: `[finalize] the database transaction was rolled back, but ${target} can not be restored: its backup ${backupFileName} is missing`,
        });
        return;
      }
      if (isS3ConditionFailedError(err) || isS3NotFoundError(err)) {
        error({
          msg: `[finalize] the database transaction was rolled back, but ${target} was changed by someone else in the meantime: it is left as is${kept}`,
        });
        return;
      }
      error({
        msg: `[finalize] undoing the change of ${target} after the rollback of the database transaction failed${kept}`,
        error: errorToLogObject(err),
      });
      return;
    }
    if (uncertain) {
      error({
        msg: `[finalize] ${target} was restored, but the failed change to it may still be executed by S3 later${kept}`,
      });
    } else if (backupFileName) {
      await deleteFromS3Logged(
        [backupFileName],
        `[finalize] removing backup ${backupFileName} failed`
      );
    }
    return after;
  }

  /**
   * Returns the S3 objects an upload or copy request reads or writes, based on its (safe) body:
   * the sources of the copies (fileHref) and the destinations of all uploaded or copied files.
   * Locking these (see lockS3Objects) before any source is read prevents a copy from publishing
   * content another request promoted temporarily and rolls back afterwards.
   * The destination names must match getS3FileNameByMultiPartBody of the generated fileObj.
   *
   * @param {Array<TMultiPartSingleBodyForFileUploads & Partial<TBodyForFileCopy>>} bodies
   * @returns {string[]}
   */
  function getS3FileNamesReadOrWrittenByBodies(bodies) {
    return bodies.flatMap((body) => {
      const destination = getS3DestinationByBody(body);
      return [
        ...(body.fileHref ? [getS3FileNameByHref(body.fileHref)] : []),
        ...(destination ? [destination] : []),
      ];
    });
  }

  /**
   * @param {TMultiPartSingleBodyForFileUploads & Partial<TBodyForFileCopy>} body
   * @returns {string | undefined} the S3 file the body uploads or copies to
   */
  function getS3DestinationByBody(body) {
    if (body.fileHref) {
      const filename =
        body.file !== undefined ? body.file : body.fileHref.split("/").pop();
      return `${hrefToKey(body.resource.href)}-${filename}`;
    }
    if (body.file) {
      return `${hrefToKey(body.resource.href)}-${body.file}`;
    }
    return undefined;
  }

  /**
   * Throws a 409 when two bodies of one request write the same S3 file: both would be promoted
   * as new (or over the same original), so one of them would fail on its condition (or both would
   * back up the same original), and which one should win is not defined.
   *
   * @param {TSriRequest} sriRequest
   * @param {Array<TMultiPartSingleBodyForFileUploads & Partial<TBodyForFileCopy>>} bodies
   * @throws {SriError}
   */
  function checkDuplicateDestinations(sriRequest, bodies) {
    const destinations = bodies.map(getS3DestinationByBody).filter((d) => d !== undefined);
    const duplicates = [...new Set(destinations.filter((d, i) => destinations.indexOf(d) !== i))];
    if (duplicates.length) {
      throw new sriRequest.SriError({
        status: 409,
        errors: [
          {
            code: "file.duplicate",
            type: "ERROR",
            message: `The request writes the same file more than once: ${duplicates.join(", ")}`,
          },
        ],
      });
    }
  }

  /**
   * Throws a 400 when one of the S3 keys is longer than S3 allows, instead of letting the upload
   * or copy fail on S3 with a server error. Tmp and backup names are bounded (see
   * getTmpFilename), so only the real keys need to be checked.
   *
   * @param {TSriRequest} sriRequest
   * @param {string[]} s3filenames
   * @throws {SriError}
   */
  function checkS3KeyLengths(sriRequest, s3filenames) {
    const tooLong = s3filenames.filter(
      (f) => Buffer.byteLength(f, "utf8") > S3_MAX_KEY_BYTES
    );
    if (tooLong.length) {
      throw new sriRequest.SriError({
        status: 400,
        errors: [
          {
            code: "filename.too.long",
            type: "ERROR",
            message: `The filename is too long: the resulting storage key may be at most ${S3_MAX_KEY_BYTES} bytes`,
          },
        ],
      });
    }
  }

  /**
   * @typedef {{
   *   target: string,
   *   tmpFileName: string,
   *   filename: string,
   *   attachmentKey: string,
   *   existed: boolean,
   *   backupFileName?: string,
   *   backupConfirmed: boolean,
   *   copyAttempted: boolean,
   *   copyConfirmed: boolean,
   *   originalEtag?: string,
   *   etag?: string,
   * }} TRename
   */

  /**
   * This function will rename the uploaded / copied attachments from
   * their temporarily filenames to their real filenames.
   * The caller must hold the locks on the real filenames (see lockS3Objects).
   * @param {TPendingTx | undefined} pendingTx see lockS3Objects
   * @param {*} attachmentsWithFileObj
   * @returns
   */
  async function renameAttachmentsToRealNames(pendingTx, attachmentsWithFileObj) {
    // NOTE: an S3 copy that reports an error may still have been executed (e.g. a timeout after
    // S3 did the copy), so the state is tracked as 'attempted' instead of 'succeeded'.
    /** @type {Array<TRename>} */
    const renames = attachmentsWithFileObj.map((file) => ({
      target: getS3FileNameByMultiPartBody(file),
      tmpFileName: file.fileObj.tmpFileName,
      filename: file.fileObj.filename,
      attachmentKey: file.attachment.key,
      existed: false,
      backupFileName: undefined,
      backupConfirmed: false,
      copyAttempted: false,
      copyConfirmed: false,
    }));

    try {
      // 1. back up existing files that will be overwritten, so they can be restored on failure.
      //    A target is only overwritten when it is known not to exist or has a confirmed backup:
      //    otherwise a rollback would remove it as a new file and the original would be lost.
      await settleAllOrThrow(
        renames.map(async (r) => {
          // a 403 on the HEAD (without s3:ListBucket) is resolved by a GET, see getEtagState
          const state = await getEtagState(r.target);
          if (state === FORBIDDEN && !fullPluginConfig.conditionalWrites) {
            // missing or not readable: only If-None-Match: * makes it safe to take it as new,
            // otherwise a file that can not be backed up could be overwritten
            throw new Error(
              `[renameAttachmentsToRealNames] ${r.target} is missing or not readable (403): it is not overwritten without conditionalWrites`
            );
          }
          const etag = state === FORBIDDEN ? null : state;
          if (etag === null) {
            // new (the promotion is conditional on that, If-None-Match: *)
            return;
          }
          if (etag === undefined) {
            throw new Error(
              `[renameAttachmentsToRealNames] the state of ${r.target} on S3 is unknown: it is not overwritten`
            );
          }
          r.originalEtag = etag;
          r.backupFileName = getTmpFilename(`backup-${r.filename}`);
          try {
            await copyFileKeepMetadata(r.backupFileName, r.target);
            logBackupCreated(r.target, r.backupFileName);
          } catch (err) {
            if (isS3NotFoundError(err)) {
              // gone in the meantime: new after all
              r.backupFileName = undefined;
              r.originalEtag = undefined;
              return;
            }
            // e.g. a 403: there is no backup, so do not overwrite
            throw err;
          }
          r.existed = true;
          r.backupConfirmed = true;
        })
      );
      // 2. copy the tmp files to their real names (tmp files are kept until all succeeded)
      await settleAllOrThrow(
        renames.map(async (r) => {
          debug(`Rename ${r.tmpFileName} to ${r.target}`);
          if (fullPluginConfig.conditionalWrites && r.existed && !r.originalEtag) {
            // fail closed (see step 1): never overwrite unconditionally
            throw new Error(
              `[renameAttachmentsToRealNames] the ETag of ${r.target} is unknown: it is not overwritten unconditionally`
            );
          }
          r.copyAttempted = true;
          // conditional on the state the backup was taken from: a copy that reports an error and
          // is executed by S3 later can then not overwrite newer content of another request
          /** @type {TS3WriteCondition | undefined} */
          let condition;
          if (!r.existed) {
            condition = { IfNoneMatch: "*" };
          } else if (r.originalEtag) {
            condition = { IfMatch: r.originalEtag };
          }
          let result;
          try {
            result = await copyFile(r.target, r.tmpFileName, r.attachmentKey, condition);
          } catch (err) {
            if (condition && isS3WriteCertainlyRefused(err)) {
              // certainly not executed: the target is not ours to undo
              r.copyAttempted = false;
            }
            throw err;
          }
          r.copyConfirmed = true;
          r.etag = result?.CopyObjectResult?.ETag;
        })
      );
      if (pendingTx) {
        // the ETags are needed to undo the promotion after a rollback of the transaction
        await settleAllOrThrow(
          renames
            .filter((r) => !r.etag)
            .map(async (r) => {
              // also when the HEAD is forbidden (see getEtagOrNull)
              const etag = await getEtagOrNull(r.target);
              if (!etag) {
                throw new Error(
                  `[renameAttachmentsToRealNames] the ETag of ${r.target} after the promotion is unknown: it could not be undone`
                );
              }
              r.etag = etag;
            })
        );
      }
    } catch (err) {
      await undoRenames(renames, pendingTx);
      throw err; // the tmp files are removed by handleErrorDuringUploadOrCopy
    }

    // 3. everything is in place: remove the tmp files. The backups are removed once the database
    //    transaction is committed (or used to undo the promotion when it is rolled back), unless
    //    the hooks for that are not installed.
    if (pendingTx) {
      renames.forEach((r) =>
        registerS3Change(
          pendingTx,
          pendingS3Change({
            target: r.target,
            backupFileName: r.backupFileName,
            originalEtag: r.originalEtag,
            expectedEtag: /** @type {string} */ (r.etag),
          })
        )
      );
    }
    await deleteFromS3Logged(
      [
        ...renames.map((r) => r.tmpFileName),
        ...(pendingTx
          ? []
          : renames.filter((r) => r.backupFileName).map((r) => r.backupFileName)),
      ],
      "[renameAttachmentsToRealNames] cleanup of tmp files after rename failed"
    );
  }

  /**
   * Undoes the renames that were attempted (an attempted copy may have been executed by S3
   * even when it reported an error): newly created files are removed, overwritten files are
   * restored from their backup.
   *
   * A target is only changed when it holds the result of the copy, checked by S3 itself (see
   * conditionalWrites): the ETag of a confirmed copy is in its result. For a copy whose outcome
   * is unknown (it reported an error, e.g. a timeout) the result is identified by the ETag of its
   * source: the copy of a single-part object has the same ETag. When the target still holds its
   * previous state, there is nothing to undo; otherwise (e.g. a multipart source) the target is
   * left as is, its backup kept and logged: it could have been written by someone else.
   *
   * A copy with an unknown outcome may still be executed by S3 after this rollback, and then
   * overwrite the restored file (or create a removed new file again). To limit that, its tmp
   * source is removed before undoing (a copy that has not started yet can then no longer succeed),
   * and its backup is kept and logged so the original content can always be recovered.
   * Other backups are removed afterwards (also the ones whose creation reported an error, they
   * may exist anyway), unless the restore failed: then the backup is kept and logged so it can be
   * restored manually.
   *
   * @param {Array<TRename>} renames
   * @param {TPendingTx | undefined} pendingTx see handOverUndoneState
   */
  async function undoRenames(renames, pendingTx) {
    const attempted = renames.filter((r) => r.copyAttempted);
    // a copy is only attempted after all backups were confirmed, so an existing target always
    // has a confirmed backup here
    /** @type {string[]} */
    const backupsToRemove = renames
      .filter((r) => r.backupFileName && !(attempted.includes(r) && r.existed))
      .map((r) => /** @type {string} */ (r.backupFileName));

    /**
     * @param {string} s3filename
     * @returns {Promise<string | null | undefined>} see headEtag, undefined on any error
     */
    // also when the HEAD is forbidden (see getEtagOrNull, which does not throw)
    const headEtagOrUnknown = (s3filename) => getEtagOrNull(s3filename);
    // before the sources are removed (see above)
    const withoutResult = attempted.filter((r) => !r.etag);
    const sourceEtags = new Map(
      await Promise.all(
        withoutResult.map(async (r) => {
          const etag = await headEtagOrUnknown(r.tmpFileName);
          // the ETag of a multipart object is not the one of its copy
          return /** @type {const} */ ([r, etag && !etag.includes("-") ? etag : undefined]);
        })
      )
    );
    await deleteFromS3Logged(
      attempted.filter((r) => !r.copyConfirmed).map((r) => r.tmpFileName),
      "[undoRenames] removing the sources of the copies with an unknown outcome failed"
    );

    await Promise.all(
      attempted.map(async (r) => {
        const kept = r.existed ? `, the original file is kept as ${r.backupFileName}` : "";
        const late = r.existed
          ? `the failed copy to it may still be executed by S3 and overwrite it${kept}`
          : "the failed copy to it may still be executed by S3 and create it (without a database record)";
        let resultEtag = r.etag;
        if (!resultEtag) {
          const current = await headEtagOrUnknown(r.target);
          const previous = r.existed ? r.originalEtag : null;
          if (current !== undefined && previous !== undefined && current === previous) {
            error({ msg: `[undoRenames] ${r.target} was not changed (yet), but ${late}` });
            return;
          }
          if (!current || current !== sourceEtags.get(r)) {
            error({
              msg: `[undoRenames] ${r.target} is left as is: it can not be established that it holds the result of the failed copy (it may have been written by someone else)${kept}`,
            });
            return;
          }
          resultEtag = current;
        }
        try {
          if (r.existed) {
            const restored = await copyFileKeepMetadata(
              r.target,
              /** @type {string} */ (r.backupFileName),
              { IfMatch: resultEtag }
            );
            // an earlier change of the same object in this transaction expects the restored state
            // (a restored copy can get another ETag, e.g. with SSE-KMS)
            handOverUndoneState(
              pendingTx,
              getLockKey(r.target),
              restored?.CopyObjectResult?.ETag ?? (await getEtagOrNull(r.target))
            );
          } else {
            await deleteFromS3IfMatch(r.target, resultEtag);
          }
        } catch (err) {
          error({
            msg: `[undoRenames] ${r.existed ? "restoring" : "removing"} ${r.target} failed (or it was changed by someone else in the meantime)${kept}`,
            error: errorToLogObject(err),
          });
          return;
        }
        if (!r.copyConfirmed) {
          error({ msg: `[undoRenames] ${r.target} was ${r.existed ? "restored" : "removed"}, but ${late}` });
        } else if (r.existed) {
          backupsToRemove.push(/** @type {string} */ (r.backupFileName));
        }
      })
    );

    await deleteFromS3Logged(
      backupsToRemove,
      "[undoRenames] cleanup after failed rename failed"
    );
  }

  /**
   *
   * @param {*} bodyJsonArray
   * @returns {Promise<Array<TMultiPartSingleBodyForFileUploads | TBodyForFileCopy>>}
   */
  async function convertFilenamesInAttachmentsBodyToSafeFilenames(
    bodyJsonArray
  ) {
    return bodyJsonArray.map((b) => ({
      ...b,
      file: b.file ? getSafeFilename(b.file) : undefined,
      originalFilename: b.file,
      attachment: {
        ...b.attachment,
        name: b.attachment.name
          ? getSafeFilename(b.attachment.name)
          : undefined,
      },
    }));
  }

  /**
   * In case of error during handling of upload or copy of attachments
   * the temporarly created S3 files (if already present) should be
   * deleted.
   * @param {*} err
   * @param {TSriRequest} sriRequest
   * @param {*} attachmentsRcvd
   */
  async function handleErrorDuringUploadOrCopy(
    err,
    sriRequest,
    attachmentsRcvd
  ) {
    // something failed. delete all tmp files
    // delete attachments again
    sriRequest.logDebug(
      logChannel,
      "something went wrong during upload/afterupload:"
    );
    sriRequest.logDebug(logChannel, JSON.stringify(err, null, 2));

    const filenames = attachmentsRcvd
      .filter((e) => e.tmpFileName)
      .map((e) => e.tmpFileName);

    if (filenames.length) {
      try {
        await deleteFromS3(filenames);
        sriRequest.logDebug(logChannel, `${filenames.join(" & ")} deleted`);
      } catch (err) {
        sriRequest.logDebug(logChannel, "delete failed");
        sriRequest.logDebug(logChannel, err);
      }
    }

    // rethrow to signal error further on
    throw err;
  }

  /**
   * When enabled fullPluginConfig, this function will check at S3 wether a file already exists
   * and throw an error if it already exist.
   * @param { Array<TMultiPartSingleBodyForFileUploads & { fileObj: TFileObj; }> } attachmentsWithFileObj
   * @param { TSriRequest } sriRequest
   */
  async function checkAttachmentsFileExistence(
    attachmentsWithFileObj,
    sriRequest
  ) {
    if (fullPluginConfig.checkFileExistence) {
      await checkExistence(
        attachmentsWithFileObj.filter((e) => e.fileObj !== undefined),
        sriRequest
      );
    }
  }

  /**
   * This will cover standard usage of the plugin.
   * There does not seem to be projects implementing this differently.
   * @param {string} fileHref
   * @returns {string}
   */
  function defaultGetResourceForCopy(fileHref) {
    return fileHref.substring(0, fileHref.indexOf("/attachments/"));
  }

  /**
   * A function that will generate a json object that can be used in
   * sriConfig.resources.*.customRoutes in order to add a POST /resource/attachments route.
   *  * This is a multipart post, where the 'body' part is a stringified and properly escaped
   * (escaping is handled by http client) JSON array of objects, each object having the following
   * properties:
   * ```javascript
   * {
   *    file: 'remotefileName', // string
   *    attachment: {
   *      key: attachmentKey, // guid
   *      description: `this is MY file`, // string
   *    },
   *    resource: {
   *      href: resourceHref, // href to the resource to which this attachment is attached
   *    },
   * }
   * ```
   * The 'data' part(s) is (are) a file, which is the actual contents of the uploaded file.
   * There must be as many data parts, as there are records in the body part array.
   * The 'data' part(s) must be in the same order as defined in the 'body' part.
   *
   * Here is an example of a multipart post message:
   * ```
   * POST /partiesS3/attachments HTTP/1.1
   * content-type: multipart/form-data; boundary=--------------------NODENEEDLEHTTPCLIENT
   * content-length: 10977
   * host: localhost:5000
   * Connection: close
   *
   * ----------------------NODENEEDLEHTTPCLIENT
   * Content-Disposition: form-data; name="body"
   *
   * [{"file":"profile.png","attachment":{"key":"18f6f8ea-3926-4fe7-80a0-49cec88a66fd","description":"this is MY file with key 18f6f8ea-3926-4fe7-80a0-49cec88a66fd"},"resource":{"href":"/partiesS3/2691d53a-6f24-416e-9621-3cd14c05c5a6"}}]
   * ----------------------NODENEEDLEHTTPCLIENT
   * Content-Disposition: form-data; name="data"; filename="profile.png"
   * Content-Transfer-Encoding: binary
   * Content-Type: image/png
   *
   * <binary data>
   * ----------------------NODENEEDLEHTTPCLIENT--
   * ```
   *
   * @param { TRunAfterUploadFun } runAfterUpload
   * @param { TGetResourceForCopyFun } [getResourceForCopy] turns the href of the resource to copy the attachment from into the href of the resource to copy the attachment to
   * @returns {TCustomRoute}
   */
  function customRouteForUpload(
    runAfterUpload,
    getResourceForCopy = defaultGetResourceForCopy
  ) {
    // binds the route to its sri4node configuration (see attachmentsPlugin)
    const routeId = uuidv4();
    return {
      [ROUTE_ID_PROPERTY]: routeId,
      routePostfix: "/attachments",
      httpMethods: ["POST"],
      readOnly: false,
      busBoy: true,
      // Set to utf8 to deal with special characters in the filename (default is latin1)
      busBoyConfig: { defParamCharset: "utf-8" },

      /**
       * @param {IDatabase} tx
       * @param {TSriRequest} sriRequest
       * @param {import('stream').Readable} stream
       */
      streamingHandler: async (tx, sriRequest, stream, _internalUtils) => {
        let copiedAttachmentsWithFileObj = [];
        let allAttachmentsWithFileObj = [];
        let allAttachmentsToHandle = [];
        let attachmentsRcvd = [];
        /** @type {() => void} releases the in-process locks (see lockS3Objects) */
        let unlock = () => {};

        try {
          let fieldsRcvd;
          ({ attachmentsRcvd, fieldsRcvd } =
            await receiveFilesAndMetadataFromBusboyAndUploadToS3(sriRequest));

          throwErrorWhenBodyIsMissing(fieldsRcvd.body, sriRequest);

          const bodyParsed = JSON.parse(fieldsRcvd.body);
          /** @type {Array<TMultiPartSingleBodyForFileUploads>} */
          const bodyJsonArray = Array.isArray(bodyParsed)
            ? bodyParsed
            : [bodyParsed];

          validateUploadMultipartBody(bodyJsonArray, sriRequest);

          const safeBodyJsonArray =
            await convertFilenamesInAttachmentsBodyToSafeFilenames(
              bodyJsonArray
            );

          const attachmentsWithoutFileOrCopy = safeBodyJsonArray.filter(
            (e) => !e.file && !e.fileHref
          );

          // lock the sources and destinations (in one sorted acquisition) before reading any
          // source, so the copies, the existence check and the rename are not interleaved with
          // other requests writing the same files
          const s3FileNamesToLock =
            getS3FileNamesReadOrWrittenByBodies(safeBodyJsonArray);
          checkS3KeyLengths(sriRequest, s3FileNamesToLock);
          checkDuplicateDestinations(sriRequest, safeBodyJsonArray);
          const { pendingTx, unlock: unlockS3Objects } = await lockS3Objects(
            routeId,
            tx,
            s3FileNamesToLock,
            sriRequest
          );
          unlock = unlockS3Objects;

          // copy attachments in case there are fileHrefs in the multipart
          copiedAttachmentsWithFileObj = await copyAttachments(
            tx,
            sriRequest,
            safeBodyJsonArray.filter((e) => e.fileHref),
            getResourceForCopy
          );

          const uploadedAttachmentsWithFileObj =
            checkIfUploadedMetaDataMatchesUploadedAttachmentsAndGenerateAttachmentsListWithFileObj(
              safeBodyJsonArray,
              sriRequest,
              attachmentsRcvd
            );

          const addMimeType = (file) => ({
            ...file,
            mimetype: mime.contentType(file.filename),
          });

          /** @type { Array<TMultiPartSingleBodyForFileUploads & { fileObj: TFileObj; }> } */
          allAttachmentsWithFileObj = [
            ...copiedAttachmentsWithFileObj.map(addMimeType),
            ...uploadedAttachmentsWithFileObj.map(addMimeType),
          ];

          allAttachmentsToHandle = [
            ...allAttachmentsWithFileObj,
            ...attachmentsWithoutFileOrCopy,
          ];

          await checkAttachmentsFileExistence(
            allAttachmentsWithFileObj,
            sriRequest
          );
          await applyRunAfterUploadFun(
            fullPluginConfig,
            sriRequest,
            runAfterUpload,
            allAttachmentsToHandle
          );

          // now that we validated the json body resource requirement, we can finally check security
          await checkSecurity(tx, sriRequest, safeBodyJsonArray, "create");

          // all files are now uploaded into their TMP versions,
          // rename the files to their real names now.
          await renameAttachmentsToRealNames(pendingTx, allAttachmentsWithFileObj);
        } catch (err) {
          await handleErrorDuringUploadOrCopy(err, sriRequest, [
            ...copiedAttachmentsWithFileObj.map((e) => e.fileObj),
            ...attachmentsRcvd,
          ]);
        } finally {
          unlock();
        }

        const response = allAttachmentsToHandle.map((file) => ({
          status: 200,
          href: `${file.resource.href}/attachments/${file.attachment.key}`,
        }));
        stream.push(response);
      },
    };
  }

  /**
   * A function that will generate a json object that can be used in
   * sriConfig.resources.*.customRoutes in order to add a POST /resource/attachments/copy route.
   *
   * Creates a copy of attachments directly on S3 based on their attachment href to avoid
   * downloading and uploading attachments.
   *
   * [ used by activityplans-api and content-api when an activityplan or content item is copied ]
   *
   * The body of the request should be an array of objects or a single object with
   * the following structure (same as body in multipart upload but with fileHref property):
   * ```javascript
   *  {
   *    fileHref: "/things/1/attachments/profile1.png", // the url of the attachment to copy
   *    file: "profile1.png",
   *    attachment: {
   *      key: attachmentCopyKey1,
   *      description: `this is MY file with key ${attachmentCopyKey1}`,
   *    },
   *    resource: {
   *      href: resourceCopyHref,
   *    },
   *  },
   * ```
   *
   * @param { TRunAfterUploadFun } runAfterUpload
   * @param { TGetResourceForCopyFun } [getResourceForCopy] turns the href of the resource to copy the attachment from into the href of the resource to copy the attachment to
   * @returns {TCustomRoute}
   */
  function customRouteForUploadCopy(
    runAfterUpload,
    getResourceForCopy = defaultGetResourceForCopy
  ) {
    // binds the route to its sri4node configuration (see attachmentsPlugin)
    const routeId = uuidv4();
    return {
      [ROUTE_ID_PROPERTY]: routeId,
      routePostfix: "/attachments/copy",
      httpMethods: ["POST"],
      readOnly: false,

      /**
       *
       * @param {IDatabase} tx
       * @param {TSriRequest} sriRequest
       * @returns {Promise<import("sri4node").TSriResult>}
       */
      handler: async (tx, sriRequest, _customMapping, _internalUtils) => {
        /** @type { Array<TMultiPartSingleBodyForFileUploadsWithFileObj & TBodyForFileCopy> } */
        let copiedAttachmentsWithFileObj = [];
        /** @type {() => void} releases the in-process locks (see lockS3Objects) */
        let unlock = () => {};

        try {
          throwErrorWhenBodyIsMissing(sriRequest.body, sriRequest);

          /** @type { Array<TBodyForFileCopy> } */
          const bodyJsonArray = Array.isArray(sriRequest.body)
            ? sriRequest.body
            : [sriRequest.body];

          validateUploadForCopyBody(bodyJsonArray, sriRequest);

          const safeBodyJsonArray =
            await convertFilenamesInAttachmentsBodyToSafeFilenames(
              bodyJsonArray
            );

          // lock the sources and destinations (in one sorted acquisition) before reading any
          // source, so the copies, the existence check and the rename are not interleaved with
          // other requests writing the same files
          const s3FileNamesToLock =
            getS3FileNamesReadOrWrittenByBodies(safeBodyJsonArray);
          checkS3KeyLengths(sriRequest, s3FileNamesToLock);
          checkDuplicateDestinations(sriRequest, safeBodyJsonArray);
          const { pendingTx, unlock: unlockS3Objects } = await lockS3Objects(
            routeId,
            tx,
            s3FileNamesToLock,
            sriRequest
          );
          unlock = unlockS3Objects;

          copiedAttachmentsWithFileObj = await copyAttachments(
            tx,
            sriRequest,
            safeBodyJsonArray,
            getResourceForCopy
          );

          await checkAttachmentsFileExistence(
            copiedAttachmentsWithFileObj,
            sriRequest
          );

          await applyRunAfterUploadFun(
            fullPluginConfig,
            sriRequest,
            runAfterUpload,
            copiedAttachmentsWithFileObj
          );

          // now that we validated the json body resource requirement, we can finally check security
          await checkSecurity(tx, sriRequest, safeBodyJsonArray, "create");

          // all files are now uploaded into their TMP versions,
          // rename the files to their real names now.
          await renameAttachmentsToRealNames(pendingTx, copiedAttachmentsWithFileObj);
        } catch (err) {
          await handleErrorDuringUploadOrCopy(
            err,
            sriRequest,
            copiedAttachmentsWithFileObj.map((e) => e.fileObj)
          );
        } finally {
          unlock();
        }

        return {
          status: 200,
          body: copiedAttachmentsWithFileObj.map((file) => ({
            status: 200,
            href: `${file.resource.href}/attachments/${file.attachment.key}`,
          })),
        };
      },
    };
  }


  /**
   * A function that will generate a json object that can be used in
   * sriConfig.resources.*.customRoutes in order to add a GET
   * /resource/attachments/<filename> route to download an attachment.
   *
   * Any filename is accepted (with or without extension), except a uuid-like string
   * (36 hex digits and dashes, case-insensitive because express routing is case-insensitive
   * by default), because that path is handled by customRouteForGet.
   * @param { TCheckDownloadFun } [checkDownload]
   * @param { TGetCacheHeadersFun } [getCacheHeaders]
   * @returns {TCustomRoute}
   */
  function customRouteForDownload(checkDownload, getCacheHeaders) {
    return {
      routePostfix: "/:key/attachments/:filename([0-9a-f-]{0,}[^/0-9a-f-][^/]{0,}|[^/]{1,35}|[^/]{37,})",
      httpMethods: ["GET"],
      readOnly: true,
      binaryStream: true,

      /**
       * @type { TStreamingCustomRoute['beforeStreamingHandler'] }
       */
      beforeStreamingHandler: async (
        tx,
        sriRequest,
        _customMapping,
        _internalUtils
      ) => {
        await checkSecurity(tx, sriRequest, null, "read");
        sriRequest.logDebug(logChannel, sriRequest.params.filename);
        if (checkDownload)
          await checkDownload(
            tx,
            sriRequest,
            sriRequest.params.key,
            sriRequest.params.filename
          );

        let contentType = "application/octet-stream";

        if (mime.lookup(sriRequest.params.filename)) {
          contentType = mime.lookup(sriRequest.params.filename);
        }

        const cacheHeaders = getCacheHeaders ? await getCacheHeaders(tx, sriRequest) : [];

        return {
          status: 200,
          headers: [
            // was (deprecated) 'escape' instead of 'encodeURIComponent'
            [
              "Content-Disposition",
              `inline; filename="${encodeURIComponent(
                sriRequest.params.filename
              )}"`,
            ],
            ["Content-Type", contentType],
            ...cacheHeaders
          ],
        };
      },
      /**
       * @type { TStreamingCustomRoute['streamingHandler'] }
       */
      streamingHandler: async (tx, sriRequest, stream, _internalUtils) => {
        await handleFileDownload(tx, sriRequest, stream, false);
        sriRequest.logDebug(logChannel, "streaming download done");
        return null;
      },
    };
  }

  /**
   * A function that will generate a json object that can be used in
   * sriConfig.resources.*.customRoutes in order to add a DELETE
   * /resource/:key/attachments/:attachmentKey route to delete an attachment.
   *
   * @param {TGetFileNameHandlerFun} getFileNameHandler an (async) function that will return the right filename (can do a search on the database for example)
   * @param {TAfterHandlerFun} afterHandler
   *
   * @returns {TCustomRoute}
   */
  function customRouteForDelete(getFileNameHandler, afterHandler) {
    // binds the route to its sri4node configuration (see attachmentsPlugin)
    const routeId = uuidv4();
    return {
      [ROUTE_ID_PROPERTY]: routeId,
      routePostfix: "/:key/attachments/:attachmentKey([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})",
      readOnly: false,
      httpMethods: ["DELETE"],
      /**
       * @type { TNonStreamingCustomRoute['beforeHandler'] }
       */
      beforeHandler: async (tx, sriRequest, _customMapping, _internalUtils) => {
        await checkSecurity(tx, sriRequest, null, "delete");
      },
      /**
       * @type { TNonStreamingCustomRoute['handler'] }
       */
      handler: async (tx, sriRequest, _customMapping, _internalUtils) => {
        const filename = await getFileNameHandler(
          tx,
          sriRequest,
          sriRequest.params.key,
          sriRequest.params.attachmentKey
        );
        // wait for requests writing the same file: otherwise their rollback could restore the
        // file after this delete was reported as successful
        const { pendingTx, unlock } = await lockS3Objects(
          routeId,
          tx,
          [getS3FileNameBySriRequestAndAttachmentFilename(sriRequest, filename)],
          sriRequest
        );
        try {
          await handleFileDelete(pendingTx, sriRequest, filename);
        } finally {
          unlock();
        }
        return {
          status: 204,
        };
      },
      afterHandler: async (tx, sriRequest, _customMapping, _internalUtils) => {
        await afterHandler(
          tx,
          sriRequest,
          sriRequest.params.key,
          sriRequest.params.attachmentKey
        );
      },
    };
  }

  /**
   * A function that will generate a json object that can be used in
   * sriConfig.resources.*.customRoutes in order to add a GET
   * /resource/:key/attachments/:attachmentKey route to get an attachment.
   *
   * @param { TGetAttJsonFun } getAttJson
   * @returns {TCustomRoute}
   */
  function customRouteForGet(getAttJson) {
    return {
      routePostfix: "/:key/attachments/:attachmentKey([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})",
      httpMethods: ["GET"],
      readOnly: true,
      beforeHandler: async (tx, sriRequest, _customMapping, _internalUtils) => {
        await checkSecurity(tx, sriRequest, null, "read");
      },
      handler: async (tx, sriRequest, _customMapping, _internalUtils) => ({
        body: await getAttJson(
          tx,
          sriRequest,
          sriRequest.params.key,
          sriRequest.params.attachmentKey,
        ),
        status: 200,
      }),
    };
  }

  // FIRST CHECK IF THE BUCKET EXISTS, otherwise it makes no sense to return an instance
  // of the utils if we are going to get in trouble later on
  await checkOrCreateBucket();

  // RETURN AN OBJECT CONTAINING UTILITY FUNCTIONS
  return {
    customRouteForUpload,
    customRouteForUploadCopy,
    customRouteForDownload,
    customRouteForDelete,
    customRouteForGet,
    plugin: attachmentsPlugin,
  };
}

module.exports = {
  sri4nodeAttachmentUtilsFactory,
  attachmentsPlugin,
};
