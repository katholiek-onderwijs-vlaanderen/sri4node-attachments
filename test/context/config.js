/* Configuration for sri4node, used for our server.js, but also for mocha tests */
const sri4node = require("sri4node");
const { sri4nodeAttachmentUtilsFactory } = require("../../js/sri4node-attachments.js");
const partiesFactory = require("./parties");

/**
 *
 * @returns { Promise<import('sri4node').TSriConfig> }
 */
module.exports = async function (handleMultipleUploadsTogether = false, uploadInSequence = true, customStoreAttachment = undefined, customCheckDownload = undefined) {
  const attachmentUtilsForS3 = await sri4nodeAttachmentUtilsFactory(
    {
      endpoint: "http://localhost:4566/",
      s3key: "",
      s3secret: "",
      s3bucket: "tests3bucket",
      accessKeyId: "",
      s3region: "eu-west-1",
      handleMultipleUploadsTogether,
      uploadInSequence,
      // shorter than the default (60s), so the timeout can be tested (fence waits in the other
      // tests stay well below it)
      fenceLockTimeoutMs: 5000,
    },
    sri4node
  );

  return {
    databaseConnectionParameters: {
      host: "localhost",
      port: 15435,
      database: "postgres",
      user: "postgres",
      password: "postgres",
    },
    description: "",
    logdebug: {
      channels: [
        // "sri4node-attachments",
        // "trace",
        // "general",
        // "batch",
        // "db",
        // "sql",
      ],
      json: false,
    },
    // finalizes the S3 changes after the database transaction has ended
    plugins: [attachmentUtilsForS3.plugin],
    resources: [
      partiesFactory(sri4node, attachmentUtilsForS3, "/partiesS3", customStoreAttachment, customCheckDownload),
      // Is storing files locally still supported?
      // partiesFactory(sri4node, attachmentUtilsForLocalFolder, '/partiesFolder'),
    ],
  };
};
