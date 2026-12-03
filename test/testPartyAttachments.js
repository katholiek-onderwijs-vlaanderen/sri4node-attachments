/*global Buffer, process*/
const assert = require("assert");
const { randomUUID: uuidv4 } = require("crypto");
const { debug } = require("../js/common.js");
const fs = require("fs");

const { s3PreconditionFailedError, deleteTestBucketObject, doPutFiles, uploadFilesAndCheck, copyFilesAndCheck, doGetStream, checkStreamEqual, deleteAttachmentAndVerify, createUploadBody, expectRequestError, listTmpObjects, interceptS3, emulateMissingListBucketPermission, s3ForbiddenError, commandKey, listObjectsWithPrefix, putTestBucketObject, getTestBucketObject, sendPartialMultipartAndAbort, captureServerErrorLogs, captureServerLogsOrThrow, assertErrorInServerLogs, getStreamAsBuffer } = require("./common.js");
const http = require("http");
const FormData = require("form-data");
const { Readable } = require("stream");
const { beforeEach } = require("mocha");

exports = module.exports = function (httpClient, type) {
  describe(type, function () {
    describe("PUT (customRouteForUpload)", function () {
      // checks customRouteForUpload, customRouteForDownload and customRouteForDelete
      it("should allow adding of profile picture as attachment", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey ] = Array.from({ length: 2 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;

        const responsePut = await httpClient.put({ path: resourceHref, body});
        assert.equal(responsePut.status, 201);

        // Add attachment
        debug("PUTting the profile image as attachment");
        const filesToPut = [
          {
            remotefileName: "profile.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        // Overwrite attachment
        const filesToPut2 = [
          {
            remotefileName: "profile.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut2);

        const attachmentUrl =
          type + "/" + resourceKey + "/attachments/" + attachmentKey;
        const attachmentDownloadUrl =
          type + "/" + resourceKey + "/attachments/profile.png";

        // Next : try to delete the attachment.
        const response1 = await httpClient.delete({ path: attachmentUrl });
        assert.equal(response1.status, 204);
        // Now check that is is gone..
        const response2 = await httpClient.get({ path: attachmentDownloadUrl });
        assert.equal(response2.status, 404);
      });

      it("should be idempotent", async function () {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey ] = Array.from({ length: 2 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const attachmentUrl =
          type + "/" + resourceKey + "/attachments/profile.png";

        debug("Generated UUID=" + resourceKey);
        const response = await httpClient.put({ path: resourceHref, body });
        assert.equal(response.status, 201);

        debug("PUTting the profile image as attachment");

        const filesToPut = [
          {
            remotefileName: "profile.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey,
            resourceHref,
          },
        ];

        const responsePutAtt = await doPutFiles(httpClient, type, filesToPut);
        assert.equal(responsePutAtt.status, 200);
        const getStream1 = await doGetStream(httpClient, attachmentUrl);

        // same put
        const responsePutAtt2 = await doPutFiles(httpClient, type, filesToPut);
        assert.equal(responsePutAtt2.status, 200);
        const getStream2 = await doGetStream(httpClient, attachmentUrl);

        // compare both streams
        checkStreamEqual(getStream1, getStream2);
      });

      it("replace by attachment key should work", async function () {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2 ] = Array.from({ length: 3 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;

        const responsePut = await httpClient.put({ path: resourceHref, body });
        assert.equal(responsePut.status, 201);

        // Add attachment
        debug("PUTting the profile image as attachment");
        const filesToPut = [
          {
            remotefileName: "profile.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        debug("Adding another profile picture");
        const filesToPut2 = [
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/avatar-black.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
        ];

        await uploadFilesAndCheck(httpClient, filesToPut2);

        debug("Replacing one of two attachments");
        const filesToPut3 = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/avatar-blue.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut3);

        // Check if (only) the two expected attachments are there
        const responseGet2 = await httpClient.get({ path: type + "/" + resourceKey });
        assert.equal(responseGet2.status, 200);

        const getStream1 = await doGetStream(
          httpClient,
          `/partiesS3/${resourceKey}/attachments/profile1.png`
        );

        checkStreamEqual(
          getStream1,
          fs.createReadStream("test/images/avatar-blue.png")
        );

        const getStream2 = await doGetStream(
          httpClient,
          `/partiesS3/${resourceKey}/attachments/profile2.png`
        );

        checkStreamEqual(
          getStream2,
          fs.createReadStream("test/images/avatar-black.png")
        );

        const responseGet3 = await httpClient.get({
          path: `/partiesS3/${resourceKey}/attachments/profile.png`
        });
        assert.equal(responseGet3.status, 200);
      });

      it("replace by attachment name should fail", async function () {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2, attachmentKey3] =
          Array.from({ length: 4 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;

        const responsePut = await httpClient.put({ path: resourceHref, body });
        assert.equal(responsePut.status, 201);

        // Add attachment
        debug("PUTting the profile image as attachment");
        const filesToPut = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        debug("Adding another profile picture");
        const filesToPut2 = [
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/avatar-black.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
        ];

        await uploadFilesAndCheck(httpClient, filesToPut2);

        debug("Replacing one of two attachments");
        const filesToPut3 = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/avatar-blue.png",
            attachmentKey: attachmentKey3,
            resourceHref,
          },
        ];

        // We expect an error because we are reputting an existing filename with another key.
        const basePath = resourceHref.substring(
          0,
          resourceHref.lastIndexOf("/")
        );
        const tmpBefore = new Set(await listTmpObjects());
        await expectRequestError(
          () => doPutFiles(httpClient, basePath, filesToPut3),
          409,
          "file.already.exists"
        );
        const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
        assert.deepEqual(leftovers, [], `tmp files not cleaned up: ${leftovers.join(", ")}`);
      });

      it("invalid combination of copy and upload properties should give an error", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2 ] = Array.from({ length: 3 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;

        const responsePut = await httpClient.put({ path: resourceHref, body });
        assert.equal(responsePut.status, 201);

        // Add attachment
        debug("PUTting the profile image as attachment");
        const filesToPut = [
          {
            remotefileName: "profile.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        const attachmentDownloadUrl =
          type + "/" + resourceKey + "/attachments/profile.png";

        const filesToPutInvalid = [
          {
            remotefileName: "profile2.png",
            urlToCopy: attachmentDownloadUrl,
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          }
        ];

        await uploadFilesAndCheck(httpClient, filesToPut);
        const href = filesToPut[0].resourceHref;
        const basePath = href.substring(0, href.lastIndexOf("/"));
        const tmpBefore = new Set(await listTmpObjects());
        await expectRequestError(
          () => doPutFiles(httpClient, basePath, filesToPutInvalid),
          400,
          "upload.and.copy.mix"
        );
        const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
        assert.deepEqual(leftovers, [], `tmp files not cleaned up: ${leftovers.join(", ")}`);
      });

      it("should allow adding an attachment with special characters (eg ¨) in the filename", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey] = Array.from({ length: 2 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;

        const responsePut = await httpClient.put({ path: resourceHref, body });
        assert.equal(responsePut.status, 201);

        // Add attachment
        debug("PUTting the profile image as attachment");
        const filesToPut = [
          {
            remotefileName: "pröfile.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);
      });
    });

    describe("PUT MULTIPLE (customRouteForUpload)", function () {
      it("should allow adding of 2 files as attachment in a single POST multipart/form-data operation" +
                  "+ combination of existing attachments with a new one + delete of attachment", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2, attachmentKey3 ] = Array.from({ length: 4 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const attachmentUrl1 =
          type + "/" + resourceKey + "/attachments/" + attachmentKey1;
        const attachmentDownloadUrl1 =
          type + "/" + resourceKey + "/attachments/profile1.png";
        const attachmentDownloadUrl2 =
          type + "/" + resourceKey + "/attachments/profile2.png";
        const attachmentDownloadUrl3 =
          type + "/" + resourceKey + "/attachments/profile3.png";

        const response = await httpClient.put({ path: resourceHref, body });
        assert.equal(response.status, 201);

        debug("PUTting the profile images as attachments");
        const filesToPut = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
        ];

        await uploadFilesAndCheck(httpClient, filesToPut);

        // Multiple upload with one extra attachment
        const filesToPut2 = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
          {
            remotefileName: "profile3.png",
            localFilename: "test/images/avatar-black.png",
            attachmentKey: attachmentKey3,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut2);

        // Next : try to delete one resource.
        const response1 = await httpClient.delete({ path: attachmentUrl1 });
        assert.equal(response1.status, 204);
        // Now check that one attachment is gone and the others are still available
        const response2 = await httpClient.get({ path: attachmentDownloadUrl1 });
        assert.equal(response2.status, 404);
        const response3 = await httpClient.get({ path: attachmentDownloadUrl2 });
        assert.equal(response3.status, 200);
        const response4 = await httpClient.get({ path: attachmentDownloadUrl3 });
        assert.equal(response4.status, 200);
      });

      it("should also allow copying of existing files as (together with uploading some files) single POST multipart/form-data operation", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2, attachmentKey3 ] = Array.from({ length: 4 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const attachmentDownloadUrl1 =
          type + "/" + resourceKey + "/attachments/profile1.png";

        const response = await httpClient.put({ path: resourceHref, body });
        assert.equal(response.status, 201);

        debug("PUTting 1 profile image as attachment");
        const filesToPut = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
        ];

        await uploadFilesAndCheck(httpClient, filesToPut);

        // Multiple upload with one extra attachment which is a copy of an existing attachment
        const filesToPut2 = [
          {
            remotefileName: "profile2.png",
            urlToCopy: attachmentDownloadUrl1,
            attachmentKey: attachmentKey2,
            resourceHref,
          },
          {
            remotefileName: "profile3.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey3,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut2);
      });

    });

    describe("customRouteForGet", function () {
      it("/resource/:key/attachments/:attachmentKey should work", async () => {
        // this function implicitly tests functions passed to
        // customRouteForUpload, customRouteForUploadCopy, customRouteForDelete and customRouteForGet

        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey ] = Array.from({ length: 2 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const localFilename = "test/images/orange-boy-icon.png";
        const attachmentUrl = `${type}/${resourceKey}/attachments/${attachmentKey}`;
        const attachmentDownloadUrl =
          type + "/" + resourceKey + "/attachments/profile.png";

        const responsePut = await httpClient.put({ path: resourceHref, body });
        assert.equal(responsePut.status, 201);

        // Add attachment
        debug("PUTting the profile image as attachment");
        const filesToPut = [
          {
            remotefileName: "profile.png",
            localFilename,
            attachmentKey,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        const responseGetAtt1 = await httpClient.get({ path:
          `${type}/${resourceKey}/attachments/${attachmentKey}`
        });
        assert.equal(responseGetAtt1.status, 200);
        assert.equal(
          responseGetAtt1.body.description,
          `this is MY file with key ${attachmentKey}`
        );

        // Copy resource and attachment
        const [resourceCopyKey, attachmentCopyKey ] = Array.from({ length: 2 }, () => uuidv4());
        const resourceCopyHref = type + "/" + resourceCopyKey;
        const copyResponse = await httpClient.put({ path: resourceCopyHref, body });
        assert.equal(copyResponse.status, 201);

        const FileToCopy =
        [{
          remotefileName: "profile1.png",
          urlToCopy: attachmentDownloadUrl,
          attachmentKey: attachmentCopyKey,
          resourceHref: resourceCopyHref,
        }];
        await copyFilesAndCheck(httpClient, FileToCopy);

        const attachmentCopyUrl = `${type}/${resourceCopyKey}/attachments/${attachmentCopyKey}`;
        const attachmentCopyDownloadUrl = `${type}/${resourceCopyKey}/attachments/profile1.png`;

        const responseGetAtt2 = await httpClient.get({ path: attachmentCopyUrl });
        assert.equal(responseGetAtt2.status, 200);

        // Delete and verify the copied attachment
        await deleteAttachmentAndVerify(
          httpClient,
          attachmentCopyUrl,
          attachmentCopyDownloadUrl
        );

        // Verify if original attachment is still there
        const responseGetAtt3 = await httpClient.get({ path: attachmentUrl });
        assert.equal(responseGetAtt3.status, 200);
        assert.equal(
          responseGetAtt3.body.description,
          `this is MY file with key ${attachmentKey}`
        );

        // Delete and verify the original attachment
        await deleteAttachmentAndVerify(httpClient, attachmentUrl, attachmentDownloadUrl);
      });
    });

    describe("download contract (backward compatibility)", function () {
      it("returns 404 for a non-existing attachment", async () => {
        const resourceKey = uuidv4();
        await httpClient.put({
          path: `${type}/${resourceKey}`,
          body: { type: "person", name: "test user", status: "active" },
        });
        const res = await httpClient.get({
          path: `${type}/${resourceKey}/attachments/does-not-exist.png`,
        });
        assert.equal(res.status, 404);
      });

      it("returns 200 with correct content-type and content-disposition", async () => {
        const resourceKey = uuidv4();
        const resourceHref = `${type}/${resourceKey}`;
        await httpClient.put({
          path: resourceHref,
          body: { type: "person", name: "test user", status: "active" },
        });
        await uploadFilesAndCheck(httpClient, [
          {
            remotefileName: "profile.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: uuidv4(),
            resourceHref,
          },
        ]);
        const res = await httpClient.get({
          path: `${resourceHref}/attachments/profile.png`,
          streaming: true,
        });
        assert.equal(res.status, 200);
        assert.match(String(res.headers["content-type"]), /image\/png/);
        assert.match(String(res.headers["content-disposition"] ?? ""), /profile\.png/);
      });

      it("downloads an attachment without extension", async () => {
        const resourceKey = uuidv4();
        const resourceHref = `${type}/${resourceKey}`;
        await httpClient.put({
          path: resourceHref,
          body: { type: "person", name: "test user", status: "active" },
        });
        await uploadFilesAndCheck(httpClient, [
          {
            remotefileName: "README",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: uuidv4(),
            resourceHref,
          },
        ]);
        const res = await httpClient.get({
          path: `${resourceHref}/attachments/README`,
          streaming: true,
        });
        assert.equal(res.status, 200);
        assert.match(String(res.headers["content-disposition"] ?? ""), /README/);
      });

      it("still routes a uuid to customRouteForGet (json, not a file)", async () => {
        const resourceKey = uuidv4();
        const attachmentKey = uuidv4();
        const resourceHref = `${type}/${resourceKey}`;
        await httpClient.put({
          path: resourceHref,
          body: { type: "person", name: "test user", status: "active" },
        });
        await uploadFilesAndCheck(httpClient, [
          {
            remotefileName: "profile.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey,
            resourceHref,
          },
        ]);
        const res = await httpClient.get({
          path: `${resourceHref}/attachments/${attachmentKey}`,
        });
        assert.equal(res.status, 200);
        assert.equal(res.body.key, attachmentKey);
      });

      it("routes an uppercase uuid path to customRouteForGet (express routing is case-insensitive)", async () => {
        const resourceHref = `${type}/${uuidv4()}`;
        await httpClient.put({
          path: resourceHref,
          body: { type: "person", name: "test user", status: "active" },
        });
        const attachmentKey = uuidv4();
        await uploadFilesAndCheck(httpClient, [
          { remotefileName: "profile.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
        ]);
        const res = await httpClient.get({
          path: `${resourceHref}/attachments/${attachmentKey.toUpperCase()}`,
        });
        // must be handled by customRouteForGet: JSON metadata of the attachment, not the file
        assert.equal(res.status, 200);
        assert.match(String(res.headers["content-type"]), /application\/json/);
        assert.equal(res.body.key, attachmentKey);
        assert.equal(res.body.description, `this is MY file with key ${attachmentKey}`);
      });

      it("an attachment uploaded with an uppercase key is reachable via its returned href", async () => {
        const resourceHref = `${type}/${uuidv4()}`;
        await httpClient.put({
          path: resourceHref,
          body: { type: "person", name: "test user", status: "active" },
        });
        const attachmentKey = uuidv4().toUpperCase();
        const putRes = await doPutFiles(httpClient, type, [
          { remotefileName: "profile.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
        ]);
        assert.equal(putRes.status, 200);
        // streaming route: body may come back as a string or buffer, and may be nested ([[{...}]])
        const putBody =
          typeof putRes.body === "string" || Buffer.isBuffer(putRes.body)
            ? JSON.parse(putRes.body.toString())
            : putRes.body;
        const href = [putBody].flat(Infinity)[0]?.href;
        assert.ok(href, `no href in upload response: ${JSON.stringify(putBody)}`);
        assert.ok(href.endsWith(attachmentKey), `unexpected href ${href}`);

        const res = await httpClient.get({ path: href });
        assert.equal(res.status, 200);
        assert.equal(res.body.key, attachmentKey);

        // delete via the returned href must remove metadata and file
        const delRes = await httpClient.delete({ path: href });
        assert.equal(delRes.status, 204);
        assert.equal((await httpClient.get({ path: href })).status, 404);
        assert.equal(
          (await httpClient.get({ path: `${resourceHref}/attachments/profile.png` })).status,
          404
        );
      });

    });

    describe("customRouteForUploadCopy", function () {
      it("copy attachments should work", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2 ] = Array.from({ length: 3 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const attachmentUrl1 =
          type + "/" + resourceKey + "/attachments/profile1.png";
        const attachmentUrl2 =
          type + "/" + resourceKey + "/attachments/profile2.png";

        const response = await httpClient.put({ path: resourceHref, body });
        assert.equal(response.status, 201);

        debug("PUTting the profile images as attachments");
        const filesToPut = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        // Copy the resource
        const resourceCopyKey = uuidv4();
        const resourceCopyHref = type + "/" + resourceCopyKey;
        const copyResponse = await httpClient.put({ path: resourceCopyHref, body });
        assert.equal(copyResponse.status, 201);

        // Copy the attachments
        const [attachmentCopyKey1, attachmentCopyKey2 ] = Array.from({ length: 2 }, () => uuidv4());

        const copyAttBody = createUploadBody([
          { remotefileName: "profile1.png",
            attachmentKey: attachmentCopyKey1,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl1,
          },
          { remotefileName: "profile2.png",
            attachmentKey: attachmentCopyKey2,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl2,
          },
        ]);
        const copyAttResult = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody,
        });
        assert.equal(copyAttResult.status, 200);

        // verify if the copied attachments are present
        const attachmentCopyUrl1 =
          type + "/" + resourceCopyKey + "/attachments/profile1.png";
        const attachmentCopyUrl2 =
          type + "/" + resourceCopyKey + "/attachments/profile2.png";

        const responseGetCopyAtt1 = await httpClient.get({ path: attachmentCopyUrl1 });
        assert.equal(responseGetCopyAtt1.status, 200);

        const responseGetCopyAtt2 = await httpClient.get({ path: attachmentCopyUrl2 });
        assert.equal(responseGetCopyAtt2.status, 200);
      });

      it("copy attachments should work without 'file' property", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };

        const [resourceKey, attachmentKey1, attachmentKey2] = Array.from({ length: 4 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const attachmentUrl1 =
          type + "/" + resourceKey + "/attachments/profile1.png";
        const attachmentUrl2 =
          type + "/" + resourceKey + "/attachments/profile2.png";

        const response = await httpClient.put({ path: resourceHref, body });
        assert.equal(response.status, 201);

        debug("PUTting the profile images as attachments");
        const filesToPut = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        // Copy the resource
        const resourceCopyKey = uuidv4();
        const resourceCopyHref = type + "/" + resourceCopyKey;
        const copyResponse = await httpClient.put({ path: resourceCopyHref, body });
        assert.equal(copyResponse.status, 201);

        // Copy the attachments
        const [attachmentCopyKey1, attachmentCopyKey2 ] = Array.from({ length: 2 }, () => uuidv4());

        const copyAttBody = createUploadBody([
          { attachmentKey: attachmentCopyKey1,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl1,
          },
          { attachmentKey: attachmentCopyKey2,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl2,
          },
        ]);

        const copyAttResult = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody,
        });
        assert.equal(copyAttResult.status, 200);

        // verify if the copied attachments are present
        const attachmentCopyUrl1 =
          type + "/" + resourceCopyKey + "/attachments/profile1.png";
        const attachmentCopyUrl2 =
          type + "/" + resourceCopyKey + "/attachments/profile2.png";

        const responseGetCopyAtt1 = await httpClient.get({ path: attachmentCopyUrl1 });
        assert.equal(responseGetCopyAtt1.status, 200);

        const responseGetCopyAtt2 = await httpClient.get({ path: attachmentCopyUrl2 });
        assert.equal(responseGetCopyAtt2.status, 200);
      });

      it("copy attachments without fileHref should result in proper error", async () => {
        const [ resourceCopyKey, attachmentCopyKey1] = Array.from({ length: 2 }, () => uuidv4());
        const resourceCopyHref = type + "/" + resourceCopyKey;

        const copyAttBody = createUploadBody([
          { remotefileName: "profile1.png",
            attachmentKey: attachmentCopyKey1,
            resourceHref: resourceCopyHref,
            // urlToCopy NOT DEFINED -> no fileHref
          },
        ]);
        const copyAttResult = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody,
        });
        assert.equal(copyAttResult.status, 400);
        assert.equal(
          copyAttResult.body.errors[0].code,
          "missing.json.fileHref"
        );
      });

      it("missing body should result in proper error", async () => {
        const copyAttResult = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: undefined,
        });

        assert.equal(copyAttResult.status, 400);
        assert.equal(
          copyAttResult.body.errors[0].code,
          "missing.json.body.attachment"
        );
      });

      it("should be idempotent", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2 ] = Array.from({ length: 3 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const attachmentUrl1 =
          type + "/" + resourceKey + "/attachments/profile1.png";
        const attachmentUrl2 =
          type + "/" + resourceKey + "/attachments/profile2.png";

        const response = await httpClient.put({ path: resourceHref, body });
        assert.equal(response.status, 201);

        debug("PUTting the profile images as attachments");
        const filesToPut = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        // Copy the resource
        const resourceCopyKey = uuidv4();
        const resourceCopyHref = type + "/" + resourceCopyKey;
        const copyResponse = await httpClient.put({ path: resourceCopyHref, body });
        assert.equal(copyResponse.status, 201);

        // Copy the attachments
        const [attachmentCopyKey1, attachmentCopyKey2 ] = Array.from({ length: 2 }, () => uuidv4());

        const copyAttBody = createUploadBody([
          { remotefileName: "profile1.png",
            attachmentKey: attachmentCopyKey1,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl1,
          },
          { remotefileName: "profile2.png",
            attachmentKey: attachmentCopyKey2,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl2,
          },
        ]);
        const copyAttResult = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody,
        });
        assert.equal(copyAttResult.status, 200);

        // Copy the attachments again
        const copyAttResult2 = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody,
        });
        assert.equal(copyAttResult2.status, 200);
      });


      it("replace by attachment key", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2 ] = Array.from({ length: 3 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const attachmentUrl1 =
          type + "/" + resourceKey + "/attachments/profile1.png";
        const attachmentUrl2 =
          type + "/" + resourceKey + "/attachments/profile2.png";

        const response = await httpClient.put({ path: resourceHref, body });
        assert.equal(response.status, 201);

        debug("PUTting the profile images as attachments");
        const filesToPut = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        // Copy the resource
        const resourceCopyKey = uuidv4();
        const resourceCopyHref = type + "/" + resourceCopyKey;
        const copyResponse = await httpClient.put({ path: resourceCopyHref, body });
        assert.equal(copyResponse.status, 201);

        // Copy the attachments
        const [attachmentCopyKey1, attachmentCopyKey2 ] = Array.from({ length: 2 }, () => uuidv4());

        const copyAttBody = createUploadBody([
          { remotefileName: "profile1.png",
            attachmentKey: attachmentCopyKey1,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl1,
          },
          { remotefileName: "profile2.png",
            attachmentKey: attachmentCopyKey2,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl2,
          },
        ]);
        const copyAttResult = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody,
        });
        assert.equal(copyAttResult.status, 200);

        // same key, different name
        const copyAttBody2 = createUploadBody([
          { remotefileName: "profile3.png",
            attachmentKey: attachmentCopyKey1,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl1,
          },
        ]);

        const copyAttResult2 = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody2,
        });
        assert.equal(copyAttResult2.status, 200);

        // Check if (only) the two expected attachments are there
        const responseGet2 = await httpClient.get({ path: resourceCopyHref });
        assert.equal(responseGet2.status, 200);
        assert.equal(responseGet2.body.attachments.length, 2);

        // Verify if the attachment name is updated
        const newAttachmentJson = responseGet2.body.attachments.find(a => a.key === attachmentCopyKey1);
        assert.notEqual(newAttachmentJson, undefined);
        assert.equal(newAttachmentJson.name.filename, 'profile3.png');
      });

      it("replace by name should fail", async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1, attachmentKey2 ] = Array.from({ length: 3 }, () => uuidv4());
        const resourceHref = type + "/" + resourceKey;
        const attachmentUrl1 =
          type + "/" + resourceKey + "/attachments/profile1.png";
        const attachmentUrl2 =
          type + "/" + resourceKey + "/attachments/profile2.png";

        const response = await httpClient.put({ path: resourceHref, body });
        assert.equal(response.status, 201);

        debug("PUTting the profile images as attachments");
        const filesToPut = [
          {
            remotefileName: "profile1.png",
            localFilename: "test/images/orange-boy-icon.png",
            attachmentKey: attachmentKey1,
            resourceHref,
          },
          {
            remotefileName: "profile2.png",
            localFilename: "test/images/little-boy-white.png",
            attachmentKey: attachmentKey2,
            resourceHref,
          },
        ];
        await uploadFilesAndCheck(httpClient, filesToPut);

        // Copy the resource
        const resourceCopyKey = uuidv4();
        const resourceCopyHref = type + "/" + resourceCopyKey;
        const copyResponse = await httpClient.put({ path: resourceCopyHref, body });
        assert.equal(copyResponse.status, 201);

        // Copy the attachments
        const [attachmentCopyKey1, attachmentCopyKey2 ] = Array.from({ length: 2 }, () => uuidv4());

        const copyAttBody = createUploadBody([
          { remotefileName: "profile1.png",
            attachmentKey: attachmentCopyKey1,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl1,
          },
          { remotefileName: "profile2.png",
            attachmentKey: attachmentCopyKey2,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl2,
          },
        ]);
        const copyAttResult = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody,
        });
        assert.equal(copyAttResult.status, 200);

        // same name, different attachment key
        const attachmentCopyKey3 = uuidv4();
        const copyAttBody2 = createUploadBody([
          { remotefileName: "profile1.png",
            attachmentKey: attachmentCopyKey3,
            resourceHref: resourceCopyHref,
            urlToCopy: attachmentUrl1,
          },
        ]);

        const tmpBefore = new Set(await listTmpObjects());
        const copyAttResult2 = await httpClient.post({
          path: `${type}/attachments/copy`,
          body: copyAttBody2,
        });
        assert.equal(copyAttResult2.status, 409);
        assert.equal(copyAttResult2.body.errors[0].code, "file.already.exists");
        const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
        assert.deepEqual(leftovers, [], `tmp files not cleaned up: ${leftovers.join(", ")}`);
      });

    });

    describe("file-less attachment", function () {
      let putAttachmentsResponse;
      let partyPutResponse;
      let attachment;
      let resourceHref;

      beforeEach(async () => {
        const body = {
          type: "person",
          name: "test user",
          status: "active",
        };
        const [resourceKey, attachmentKey1] = Array.from({ length: 4 }, () =>
          uuidv4()
        );
        resourceHref = type + "/" + resourceKey;

        partyPutResponse = await httpClient.put({ path: resourceHref, body });

        debug("PUTting a text as attachment");
        attachment = {
          description:
            "In publishing and graphic design, Lorem ipsum is a placeholder text commonly used to demonstrate the visual form of a document or a typeface without relying on meaningful content.",
          title: "Lorem Ipsum",
          myProperty: "myValue",
        };

        const filesToPut = [
          {
            attachmentKey: attachmentKey1,
            attachment: attachment,
            resourceHref,
          },
        ];

        putAttachmentsResponse = await doPutFiles(httpClient, type, filesToPut);
      });

      it("should allow text-based attachments (without files) to be PUT and simply pass them through", async () => {
        
        assert.equal(partyPutResponse.status, 201);
        assert.equal(putAttachmentsResponse.status, 200);

        const responseGet = await httpClient.get({ path: resourceHref });
        assert.equal(responseGet.status, 200);
        assert.equal(responseGet.body.attachments.length, 1);

        // check if all the properties are there with the correct values
        Object.entries(attachment).forEach(([key, value]) => {
          assert.equal(responseGet.body.attachments[0][key], value, `Mismatch in property ${key}`);
        });
      });

      it("should allow text-based attachments (without files) to be DELETEd", async () => {
        
        assert.equal(partyPutResponse.status, 201);
        assert.equal(putAttachmentsResponse.status, 200);

        const responseGet = await httpClient.get({ path: resourceHref });

        const response1 = await httpClient.delete({ path: responseGet.body.attachments[0].href });
        assert.equal(response1.status, 204);

        const responseGet2 = await httpClient.get({ path: resourceHref });
        assert.equal(responseGet2.status, 200);
        assert.equal(responseGet2.body.attachments.length, 0);
      });
    });
  });

  describe("rollback of tmp files", function () {
    this.timeout(15000);
    /** @type {undefined | (() => void)} */
    let restoreS3;
    afterEach(() => {
      restoreS3?.();
      restoreS3 = undefined;
    });

    async function createParty() {
      const resourceHref = `${type}/${uuidv4()}`;
      const res = await httpClient.put({
        path: resourceHref,
        body: { type: "person", name: "test user", status: "active" },
      });
      assert.equal(res.status, 201);
      return resourceHref;
    }

    /** A promise with its resolve function, to wait until the server reached a certain point. */
    function signal() {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    /** Tracks whether a promise has settled (without handling its rejection). */
    function trackSettled(promise) {
      const state = { settled: false };
      promise.then(
        () => {
          state.settled = true;
        },
        () => {
          state.settled = true;
        }
      );
      return state;
    }

    /** Is this the copy of a tmp file to the real file ending with suffix (a promotion)? */
    function isPromotionOf(command, suffix) {
      const key = String(commandKey(command));
      return (
        command.constructor.name === "CopyObjectCommand" &&
        String(command.input?.CopySource ?? "").endsWith(".tmp") &&
        key.endsWith(suffix)
      );
    }

    async function assertNoNewTmpFiles(tmpBefore) {
      // backups are removed in the afterRequest hook, which can run just after the client
      // received the response: retry for a short while
      let leftovers = [];
      for (let attempt = 0; attempt < 20; attempt++) {
        leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
        if (!leftovers.length) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.deepEqual(leftovers, [], `tmp files not cleaned up: ${leftovers.join(", ")}`);
    }

    // scenario 1: one tmp upload fails, the others succeed
    it("a failing tmp upload removes the tmp files of the successful uploads", async () => {
      const resourceHref = await createParty();
      const tmpBefore = new Set(await listTmpObjects());

      let failed = false;
      restoreS3 = interceptS3((command) => {
        const key = commandKey(command);
        const isTmpWrite =
          key?.endsWith(".tmp") &&
          /PutObject|CreateMultipartUpload/.test(command.constructor.name);
        // let the first tmp upload succeed, fail the second one
        if (isTmpWrite && key.includes("b.png") && !failed) {
          failed = true;
          throw new Error("injected tmp upload failure");
        }
      });

      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "a.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: uuidv4(), resourceHref },
            { remotefileName: "b.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      assert.ok(failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      await assertNoNewTmpFiles(tmpBefore);
    });

    // scenario 2: fail-fast while another upload is still in flight
    it("cleans up tmp uploads that finish after another upload already failed", async () => {
      const resourceHref = await createParty();
      const tmpBefore = new Set(await listTmpObjects());

      let failed = false;
      restoreS3 = interceptS3(async (command) => {
        const key = commandKey(command) ?? "";
        if (!key.endsWith(".tmp")) return;
        if (key.includes("slow.png")) {
          // still running when the other upload fails
          await new Promise((r) => setTimeout(r, 1000));
        } else if (key.includes("fast.png") && !failed) {
          failed = true;
          throw new Error("injected fast failure");
        }
      });

      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "slow.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: uuidv4(), resourceHref },
            { remotefileName: "fast.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      assert.ok(failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      // the slow upload has finished by now; with Promise.all it would be left behind
      await new Promise((r) => setTimeout(r, 1500));
      await assertNoNewTmpFiles(tmpBefore);
    });

    // rename failure after all uploads succeeded
    it("a failing rename removes the remaining tmp files", async () => {
      const resourceHref = await createParty();
      const tmpBefore = new Set(await listTmpObjects());

      let failed = false;
      restoreS3 = interceptS3((command) => {
        const isRename =
          command.constructor.name === "CopyObjectCommand" &&
          String(command.input?.CopySource ?? "").endsWith(".tmp") &&
          !String(commandKey(command)).endsWith(".tmp");
        if (isRename && !failed) {
          failed = true;
          throw new Error("injected rename failure");
        }
      });

      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "r1.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: uuidv4(), resourceHref },
            { remotefileName: "r2.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      assert.ok(failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      await assertNoNewTmpFiles(tmpBefore);
    });

    /**
     * Returns an S3 interceptor that fails the rename (tmp -> real name) of the file whose real
     * S3 name ends with the given suffix, after a delay so the other renames finish first.
     * @param {string} targetSuffix
     * @param {{ failed: boolean }} state
     */
    function failRenameOf(targetSuffix, state) {
      return async (command) => {
        const isRename =
          command.constructor.name === "CopyObjectCommand" &&
          String(command.input?.CopySource ?? "").endsWith(".tmp") &&
          !String(commandKey(command)).endsWith(".tmp");
        if (isRename && String(commandKey(command)).endsWith(targetSuffix) && !state.failed) {
          await new Promise((r) => setTimeout(r, 300));
          state.failed = true;
          throw new Error("injected rename failure");
        }
      };
    }

    it("a failing rename does not leave already renamed files behind", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const tmpBefore = new Set(await listTmpObjects());

      const state = { failed: false };
      restoreS3 = interceptS3(failRenameOf("-n2.png", state));

      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "n1.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: uuidv4(), resourceHref },
            { remotefileName: "n2.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      assert.ok(state.failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [], "renamed files left behind");
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a failing rename restores an overwritten attachment", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "keep.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      const state = { failed: false };
      restoreS3 = interceptS3(failRenameOf("-other.png", state));

      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            // overwrite of the existing attachment (same key) with other content
            { remotefileName: "keep.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref },
            { remotefileName: "other.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      assert.ok(state.failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      const downloaded = await doGetStream(httpClient, `${resourceHref}/attachments/keep.png`);
      await checkStreamEqual(downloaded, fs.createReadStream("test/images/orange-boy-icon.png"));
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [`${resourceKey}-keep.png`]);
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a rollback does not overwrite a concurrent upload to the same file", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "shared.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      // request A: overwrites shared.png, but the rename of other.png fails after a delay
      let failed = false;
      const promoted = signal();
      restoreS3 = interceptS3(async (command) => {
        const isRename =
          command.constructor.name === "CopyObjectCommand" &&
          String(command.input?.CopySource ?? "").endsWith(".tmp") &&
          !String(commandKey(command)).endsWith(".tmp");
        if (isRename && String(commandKey(command)).endsWith("-other.png") && !failed) {
          failed = true;
          await new Promise((r) => setTimeout(r, 1000));
          throw new Error("injected rename failure");
        }
      }, (command, response) => {
        if (isPromotionOf(command, "-shared.png")) promoted.resolve();
        return response;
      });
      const requestA = expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "shared.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref },
            { remotefileName: "other.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      requestA.catch(() => {});
      const aState = trackSettled(requestA);

      // request B: overwrites shared.png while A is still busy (A already promoted shared.png).
      // A separate client is needed: one client uses one connection, so B would wait for A.
      // wait (instead of a fixed delay) until A has really promoted the file, and check that A is
      // still busy: otherwise the test would pass without testing the concurrency
      await promoted.promise;
      assert.ok(!aState.settled, "request A finished before the concurrent request started");
      const otherHttpClient = require("./httpClient.js").httpClientFactory("http://localhost:5000");
      const responseB = await doPutFiles(otherHttpClient, type, [
        { remotefileName: "shared.png", localFilename: "test/images/little-boy-white.png", attachmentKey: existingKey, resourceHref },
      ]);
      assert.equal(responseB.status, 200);
      await requestA;
      assert.ok(failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      // B succeeded, so its content must survive the rollback of A
      const downloaded = await doGetStream(httpClient, `${resourceHref}/attachments/shared.png`);
      await checkStreamEqual(downloaded, fs.createReadStream("test/images/little-boy-white.png"));
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [`${resourceKey}-shared.png`]);
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("concurrent uploads of a new file with the same name but another key: only one succeeds", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const tmpBefore = new Set(await listTmpObjects());

      // request A: the rename of new.png is slow, so A is still busy when B checks existence
      let delayed = false;
      const promoting = signal();
      restoreS3 = interceptS3(async (command) => {
        const isRename =
          command.constructor.name === "CopyObjectCommand" &&
          String(command.input?.CopySource ?? "").endsWith(".tmp") &&
          !String(commandKey(command)).endsWith(".tmp");
        if (isRename && String(commandKey(command)).endsWith("-new.png") && !delayed) {
          delayed = true;
          promoting.resolve();
          await new Promise((r) => setTimeout(r, 1000));
        }
      });
      const requestA = doPutFiles(httpClient, type, [
        { remotefileName: "new.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
      ]);
      const aState = trackSettled(requestA);

      // request B: same filename, other key (separate client, otherwise B waits for A)
      // wait (instead of a fixed delay) until A is promoting (it holds the lock), and check that
      // A is still busy: otherwise the test would pass without testing the concurrency
      await promoting.promise;
      assert.ok(!aState.settled, "request A finished before request B started");
      const otherHttpClient = require("./httpClient.js").httpClientFactory("http://localhost:5000");
      await expectRequestError(
        () =>
          doPutFiles(otherHttpClient, type, [
            { remotefileName: "new.png", localFilename: "test/images/little-boy-white.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        409,
        "file.already.exists"
      );
      assert.equal((await requestA).status, 200);
      assert.ok(delayed, "rename of request A was never delayed");

      restoreS3();
      restoreS3 = undefined;
      const downloaded = await doGetStream(httpClient, `${resourceHref}/attachments/new.png`);
      await checkStreamEqual(downloaded, fs.createReadStream("test/images/avatar-black.png"));
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [`${resourceKey}-new.png`]);
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a rename that succeeded on S3 but reported an error is undone, and the original is kept for recovery", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "keep.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      // the copies to keep.png and fresh.png are executed by S3, but the client gets an error
      // (e.g. a timeout after S3 did the copy): only once per target, so the restore works
      const failedTargets = new Set();
      restoreS3 = interceptS3(
        () => {},
        (command, response) => {
          const key = String(commandKey(command));
          const isRename =
            command.constructor.name === "CopyObjectCommand" &&
            String(command.input?.CopySource ?? "").endsWith(".tmp") &&
            !key.endsWith(".tmp");
          if (isRename && /-(keep|fresh)\.png$/.test(key) && !failedTargets.has(key)) {
            failedTargets.add(key);
            throw new Error("injected error after the copy succeeded");
          }
          return response;
        }
      );

      const logs = await captureServerLogsOrThrow(async () => {
        await expectRequestError(
          () =>
            doPutFiles(httpClient, type, [
              // overwrite of the existing attachment (same key) with other content
              { remotefileName: "keep.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref },
              // new attachment
              { remotefileName: "fresh.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref },
            ]),
          500,
          "internal.server.error"
        );
      });
      assert.equal(failedTargets.size, 2, "injected failures were not triggered");

      restoreS3();
      restoreS3 = undefined;
      const downloaded = await doGetStream(httpClient, `${resourceHref}/attachments/keep.png`);
      await checkStreamEqual(downloaded, fs.createReadStream("test/images/orange-boy-icon.png"));
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [`${resourceKey}-keep.png`]);

      // the outcome of the copy to keep.png is unknown, so its backup is kept and logged
      const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
      assert.equal(leftovers.length, 1, `expected only the kept backup, got: ${leftovers.join(", ")}`);
      const [backup] = leftovers;
      assert.match(backup, /-backup-keep\.png\.tmp$/);
      const allLogs = logs.join("");
      assert.ok(allLogs.includes(backup), "the kept backup is not logged");
      assert.ok(allLogs.includes(`${resourceKey}-fresh.png was removed`), "the removed new file is not logged");

      // S3 executes the failed copy late, after the rollback: the original can still be recovered
      await putTestBucketObject(`${resourceKey}-keep.png`, fs.readFileSync("test/images/avatar-black.png"));
      assert.ok(
        (await getTestBucketObject(backup)).equals(fs.readFileSync("test/images/orange-boy-icon.png")),
        "the kept backup does not contain the original file"
      );
    });

    it("a rollback does not bring back a file that was deleted concurrently", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "x.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      // request A: overwrites x.png, but the rename of other.png fails after a delay
      let failed = false;
      const promoted = signal();
      restoreS3 = interceptS3(async (command) => {
        const isRename =
          command.constructor.name === "CopyObjectCommand" &&
          String(command.input?.CopySource ?? "").endsWith(".tmp") &&
          !String(commandKey(command)).endsWith(".tmp");
        if (isRename && String(commandKey(command)).endsWith("-other.png") && !failed) {
          failed = true;
          await new Promise((r) => setTimeout(r, 1000));
          throw new Error("injected rename failure");
        }
      }, (command, response) => {
        if (isPromotionOf(command, "-x.png")) promoted.resolve();
        return response;
      });
      const requestA = expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "x.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref },
            { remotefileName: "other.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      requestA.catch(() => {});
      const aState = trackSettled(requestA);

      // request D: deletes x.png while A is still busy (separate client, otherwise D waits for A)
      // wait (instead of a fixed delay) until A has really promoted the file, and check that A is
      // still busy: otherwise the test would pass without testing the concurrency
      await promoted.promise;
      assert.ok(!aState.settled, "request A finished before the concurrent request started");
      const otherHttpClient = require("./httpClient.js").httpClientFactory("http://localhost:5000");
      const responseD = await otherHttpClient.delete({ path: `${resourceHref}/attachments/${existingKey}` });
      assert.equal(responseD.status, 204);
      await requestA;
      assert.ok(failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      // D reported a successful delete, so the rollback of A may not restore x.png
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), []);
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a concurrent copy does not publish content that is rolled back afterwards", async () => {
      const sourceHref = await createParty();
      const sourceKey = sourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "src.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref: sourceHref },
      ]);
      const targetHref = await createParty();
      const targetKey = targetHref.split("/").pop();
      const tmpBefore = new Set(await listTmpObjects());

      // request A: overwrites src.png, but the rename of other.png fails after a delay
      let failed = false;
      const promoted = signal();
      restoreS3 = interceptS3(async (command) => {
        const isRename =
          command.constructor.name === "CopyObjectCommand" &&
          String(command.input?.CopySource ?? "").endsWith(".tmp") &&
          !String(commandKey(command)).endsWith(".tmp");
        if (isRename && String(commandKey(command)).endsWith("-other.png") && !failed) {
          failed = true;
          await new Promise((r) => setTimeout(r, 1000));
          throw new Error("injected rename failure");
        }
      }, (command, response) => {
        if (isPromotionOf(command, "-src.png")) promoted.resolve();
        return response;
      });
      const requestA = expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "src.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref: sourceHref },
            { remotefileName: "other.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref: sourceHref },
          ]),
        500,
        "internal.server.error"
      );
      requestA.catch(() => {});
      const aState = trackSettled(requestA);

      // request C: copies src.png while A has promoted its content temporarily
      // (separate client, otherwise C waits for A)
      // wait (instead of a fixed delay) until A has really promoted the file, and check that A is
      // still busy: otherwise the test would pass without testing the concurrency
      await promoted.promise;
      assert.ok(!aState.settled, "request A finished before the concurrent request started");
      const otherHttpClient = require("./httpClient.js").httpClientFactory("http://localhost:5000");
      const responseC = await otherHttpClient.post({
        path: `${type}/attachments/copy`,
        body: createUploadBody([
          { attachmentKey: uuidv4(), resourceHref: targetHref, urlToCopy: `${sourceHref}/attachments/src.png` },
        ]),
      });
      assert.equal(responseC.status, 200);
      await requestA;
      assert.ok(failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      // A was rolled back, so C must have copied the original content
      const downloaded = await doGetStream(httpClient, `${targetHref}/attachments/src.png`);
      await checkStreamEqual(downloaded, fs.createReadStream("test/images/orange-boy-icon.png"));
      assert.deepEqual(await listObjectsWithPrefix(sourceKey), [`${sourceKey}-src.png`]);
      assert.deepEqual(await listObjectsWithPrefix(targetKey), [`${targetKey}-src.png`]);
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a failing copy removes the tmp copies that succeeded", async () => {
      const sourceHref = await createParty();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "src1.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: uuidv4(), resourceHref: sourceHref },
        { remotefileName: "src2.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref: sourceHref },
      ]);
      const targetHref = await createParty();
      const tmpBefore = new Set(await listTmpObjects());

      let failed = false;
      restoreS3 = interceptS3(async (command) => {
        const key = String(commandKey(command));
        if (command.constructor.name === "CopyObjectCommand" && key.endsWith("-src2.png.tmp") && !failed) {
          // let the copy of src1 finish first
          await new Promise((r) => setTimeout(r, 300));
          failed = true;
          throw new Error("injected copy failure");
        }
      });

      const res = await httpClient.post({
        path: `${type}/attachments/copy`,
        body: createUploadBody([
          { attachmentKey: uuidv4(), resourceHref: targetHref, urlToCopy: `${sourceHref}/attachments/src1.png` },
          { attachmentKey: uuidv4(), resourceHref: targetHref, urlToCopy: `${sourceHref}/attachments/src2.png` },
        ]),
      });
      assert.ok(failed, "injected failure was never triggered");
      assert.equal(res.status, 500);

      restoreS3();
      restoreS3 = undefined;
      await assertNoNewTmpFiles(tmpBefore);
      assert.deepEqual(await listObjectsWithPrefix(targetHref.split("/").pop()), []);
    });

    it("a copy that succeeded on S3 but reported an error leaves no tmp file", async () => {
      const sourceHref = await createParty();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "src1.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: uuidv4(), resourceHref: sourceHref },
      ]);
      const targetHref = await createParty();
      const tmpBefore = new Set(await listTmpObjects());

      // the copy to the tmp file is executed by S3, but the client gets an error
      // (e.g. a timeout after S3 did the copy)
      let failed = false;
      restoreS3 = interceptS3(
        () => {},
        (command, response) => {
          const key = String(commandKey(command));
          if (command.constructor.name === "CopyObjectCommand" && key.endsWith("-src1.png.tmp") && !failed) {
            failed = true;
            throw new Error("injected error after the copy succeeded");
          }
          return response;
        }
      );

      const res = await httpClient.post({
        path: `${type}/attachments/copy`,
        body: createUploadBody([
          { attachmentKey: uuidv4(), resourceHref: targetHref, urlToCopy: `${sourceHref}/attachments/src1.png` },
        ]),
      });
      assert.ok(failed, "injected failure was never triggered");
      assert.equal(res.status, 500);

      restoreS3();
      restoreS3 = undefined;
      await assertNoNewTmpFiles(tmpBefore);
      assert.deepEqual(await listObjectsWithPrefix(targetHref.split("/").pop()), []);
    });

    it("an upload with a filename that is too long for S3 is refused with 400 and leaves no tmp files", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const tmpBefore = new Set(await listTmpObjects());

      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: `${"a".repeat(1000)}.png`, localFilename: "test/images/orange-boy-icon.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        400,
        "filename.too.long"
      );

      assert.deepEqual(await listObjectsWithPrefix(resourceKey), []);
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("overwriting an attachment with a long filename works (bounded tmp and backup names)", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      // the real key (resource key + '-' + filename) fits in 1024 bytes, but a tmp or backup
      // name that contains the full filename would not
      const filename = `${"a".repeat(976)}.png`;
      const tmpBefore = new Set(await listTmpObjects());

      // the S3 mock does not enforce the key length limit of S3: emulate it
      const tooLongKeys = [];
      restoreS3 = interceptS3(async (command) => {
        const key = commandKey(command);
        if (typeof key === "string" && Buffer.byteLength(key, "utf8") > 1024) {
          tooLongKeys.push(key);
          throw Object.assign(new Error("Your key is too long"), { name: "KeyTooLongError" });
        }
      });

      const first = await doPutFiles(httpClient, type, [
        { remotefileName: filename, localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      assert.equal(first.status, 200);
      const overwrite = await doPutFiles(httpClient, type, [
        { remotefileName: filename, localFilename: "test/images/avatar-black.png", attachmentKey, resourceHref },
      ]);
      assert.equal(overwrite.status, 200);
      assert.deepEqual(tooLongKeys, []);

      restoreS3();
      restoreS3 = undefined;
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [`${resourceKey}-${filename}`]);
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("uploads, overwrites and copies work without the s3:ListBucket permission (403 for missing objects)", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const targetHref = await createParty();
      const targetKey = targetHref.split("/").pop();
      const attachmentKey = uuidv4();
      const tmpBefore = new Set(await listTmpObjects());

      restoreS3 = emulateMissingListBucketPermission();

      // first-time upload (the target does not exist yet)
      const first = await doPutFiles(httpClient, type, [
        { remotefileName: "nolist.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      assert.equal(first.status, 200);
      // overwrite (the target exists, so it is backed up)
      const overwrite = await doPutFiles(httpClient, type, [
        { remotefileName: "nolist.png", localFilename: "test/images/avatar-black.png", attachmentKey, resourceHref },
      ]);
      assert.equal(overwrite.status, 200);
      // copy to a new target
      const copy = await httpClient.post({
        path: `${type}/attachments/copy`,
        body: createUploadBody([
          { attachmentKey: uuidv4(), resourceHref: targetHref, urlToCopy: `${resourceHref}/attachments/nolist.png` },
        ]),
      });
      assert.equal(copy.status, 200);

      restoreS3();
      restoreS3 = undefined;
      const downloaded = await doGetStream(httpClient, `${targetHref}/attachments/nolist.png`);
      await checkStreamEqual(downloaded, fs.createReadStream("test/images/avatar-black.png"));
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [`${resourceKey}-nolist.png`]);
      assert.deepEqual(await listObjectsWithPrefix(targetKey), [`${targetKey}-nolist.png`]);
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("an existing file whose existence cannot be determined (403) is not overwritten", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "denied.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const deniedS3Key = `${resourceKey}-denied.png`;
      const tmpBefore = new Set(await listTmpObjects());

      // the existing object denies HEAD and GetObject (so also a copy from it) with 403, while
      // writes and deletes are allowed: a 403 must not be taken for 'does not exist'
      let denied = false;
      restoreS3 = interceptS3((command) => {
        const name = command.constructor.name;
        const deniedHead = name === "HeadObjectCommand" && commandKey(command) === deniedS3Key;
        const deniedGet = name === "GetObjectCommand" && commandKey(command) === deniedS3Key;
        const deniedCopySource =
          name === "CopyObjectCommand" && String(command.input?.CopySource ?? "").endsWith(`/${deniedS3Key}`);
        if (deniedHead || deniedGet || deniedCopySource) {
          denied = true;
          throw s3ForbiddenError(deniedHead ? "Forbidden" : "AccessDenied");
        }
      });

      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "denied.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref },
            { remotefileName: "sibling.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      assert.ok(denied, "the emulated 403 was never triggered");

      restoreS3();
      restoreS3 = undefined;
      // the original is untouched and the sibling was not left behind
      assert.deepEqual(await getTestBucketObject(deniedS3Key), fs.readFileSync("test/images/orange-boy-icon.png"));
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [deniedS3Key]);
      await assertNoNewTmpFiles(tmpBefore);
    });

    // the database transaction is rolled back after the handler promoted the files on S3

    it("a dryRun upload restores the overwritten file and removes the new file on S3", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "dry.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      const res = await doPutFiles(
        httpClient,
        type,
        [
          { remotefileName: "dry.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref },
          { remotefileName: "dry-new.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref },
        ],
        "dryRun=true"
      );
      assert.equal(res.status, 200);

      // the rollback is undone in the afterRequest hook, after the response
      await assertNoNewTmpFiles(tmpBefore);
      assert.deepEqual(await getTestBucketObject(`${resourceKey}-dry.png`), fs.readFileSync("test/images/orange-boy-icon.png"));
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [`${resourceKey}-dry.png`]);
    });

    it("logs the backup of an overwritten file when it is made (recoverable by hand after a crash)", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "logged.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      // the log line must be written before the target is overwritten (a crash right after the
      // promotion must still leave the mapping in the logs): a marker is logged at the promotion
      const marker = "<<promotion of logged.png>>";
      const logs = await captureServerLogsOrThrow(async () => {
        restoreS3 = interceptS3(async (command) => {
          if (
            command.constructor.name === "CopyObjectCommand" &&
            String(commandKey(command)) === `${resourceKey}-logged.png` &&
            String(command.input?.CopySource ?? "").endsWith(".tmp")
          ) {
            process.stdout.write(`${marker}\n`);
          }
        });
        await uploadFilesAndCheck(httpClient, [
          { remotefileName: "logged.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref },
        ]);
      });
      restoreS3();
      restoreS3 = undefined;
      const allLogs = logs.join("");
      const backupLine = allLogs.search(/backup of \S*-logged\.png created as \S+-backup-logged\.png\.tmp/);
      assert.ok(allLogs.includes(marker), "the promotion was not intercepted");
      assert.ok(backupLine >= 0, "the backup was not logged");
      assert.ok(backupLine < allLogs.indexOf(marker), "the backup was logged after the promotion");
      // after the commit the backup is removed
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("logs the backup of a deleted file before the delete", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "logged-delete.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-logged-delete.png`;
      const marker = "<<delete of logged-delete.png>>";
      const logs = await captureServerLogsOrThrow(async () => {
        restoreS3 = interceptS3(async (command) => {
          const keys = command.input?.Delete?.Objects?.map((/** @type {any} */ o) => o.Key) ?? [command.input?.Key];
          if (command.constructor.name.startsWith("DeleteObject") && keys.includes(target)) {
            process.stdout.write(`${marker}\n`);
          }
        });
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
        assert.equal(res.status, 204);
      });
      restoreS3();
      restoreS3 = undefined;
      const allLogs = logs.join("");
      const backupLine = allLogs.search(/backup of \S*-logged-delete\.png created as \S+-backup-logged-delete\.png\.tmp/);
      assert.ok(allLogs.includes(marker), "the delete was not intercepted");
      assert.ok(backupLine >= 0, "the backup was not logged");
      assert.ok(backupLine < allLogs.indexOf(marker), "the backup was logged after the delete");
    });

    // conditional writes (conditionalWrites, emulated for s3mock): another writer changes the
    // target right before a write of this module, S3 must refuse that write

    /** polls until check() is true (at most 3s) */
    async function waitUntil(check, what) {
      for (let attempt = 0; attempt < 30; attempt++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.fail(`timed out waiting for: ${what}`);
    }

    it("the undo after a rollback does not overwrite content written by someone else in the meantime", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const target = `${resourceKey}-cond-undo.png`;
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "cond-undo.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());
      const newer = fs.readFileSync("test/images/avatar-blue.png");

      let interfered = false;
      const logs = await captureServerLogsOrThrow(async () => {
        restoreS3 = interceptS3(async (command) => {
          if (
            command.constructor.name === "CopyObjectCommand" &&
            commandKey(command) === target &&
            command.input.IfMatch &&
            String(command.input.CopySource).includes("-backup-") &&
            !interfered
          ) {
            interfered = true;
            await putTestBucketObject(target, newer);
          }
        });
        const res = await doPutFiles(
          httpClient,
          type,
          [{ remotefileName: "cond-undo.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref }],
          "dryRun=true"
        );
        assert.equal(res.status, 200);
        await waitUntil(() => interfered, "the restore of the dryRun");
        await new Promise((r) => setTimeout(r, 300)); // the refused restore is logged right after
      });
      restoreS3();
      restoreS3 = undefined;

      assert.deepEqual(await getTestBucketObject(target), newer, "the newer content was overwritten");
      // the original is kept as the logged backup
      const allLogs = logs.join("");
      assert.ok(allLogs.includes(`${target} was changed by someone else`), "the refused restore is not logged");
      const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
      assert.equal(leftovers.length, 1, `expected only the kept backup, got: ${leftovers.join(", ")}`);
      assert.match(leftovers[0], /-backup-cond-undo\.png\.tmp$/);
      assert.ok(allLogs.includes(leftovers[0]), "the kept backup is not logged");
      assert.deepEqual(await getTestBucketObject(leftovers[0]), fs.readFileSync("test/images/orange-boy-icon.png"));
    });

    it("a promotion does not overwrite a file created by someone else in the meantime (and the undo leaves it)", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const target = `${resourceKey}-cond-new.png`;
      const tmpBefore = new Set(await listTmpObjects());
      const foreign = fs.readFileSync("test/images/avatar-blue.png");

      let interfered = false;
      restoreS3 = interceptS3(async (command) => {
        if (
          command.constructor.name === "CopyObjectCommand" &&
          commandKey(command) === target &&
          command.input.IfNoneMatch === "*" &&
          !interfered
        ) {
          interfered = true;
          await putTestBucketObject(target, foreign);
        }
      });
      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "cond-new.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        500,
        "internal.server.error"
      );
      restoreS3();
      restoreS3 = undefined;

      assert.ok(interfered, "the promotion was not intercepted");
      assert.deepEqual(await getTestBucketObject(target), foreign, "the file of someone else was overwritten or removed");
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a delete of a file that is absent does not remove a file created by someone else right after", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "cond-absent.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-cond-absent.png`;
      // the file is absent at the HEAD of the delete (e.g. removed by hand), and created by
      // someone else right after it: emulated by a HEAD that answers 404 for an existing file
      const foreign = fs.readFileSync("test/images/avatar-blue.png");
      await putTestBucketObject(target, foreign);
      let interfered = false;
      restoreS3 = interceptS3(async (command) => {
        if (command.constructor.name === "HeadObjectCommand" && commandKey(command) === target) {
          interfered = true;
          throw Object.assign(new Error("NotFound"), { name: "NotFound", $fault: "client", $metadata: { httpStatusCode: 404 } });
        }
      });
      const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
      restoreS3();
      restoreS3 = undefined;
      assert.equal(res.status, 204);
      assert.ok(interfered, "the HEAD of the delete was not intercepted");
      assert.deepEqual(await getTestBucketObject(target), foreign, "the file of someone else was removed");
    });

    it("a delete is refused when the state of the file can not be established (no unconditional delete)", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "cond-unknown.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-cond-unknown.png`;
      // HEAD answers 403 and the GET that resolves it fails otherwise: existence and ETag are unknown
      let deleted = false;
      restoreS3 = interceptS3(async (command) => {
        const name = command.constructor.name;
        if (name === "HeadObjectCommand" && commandKey(command) === target) throw s3ForbiddenError();
        if (name === "GetObjectCommand" && commandKey(command) === target) {
          throw Object.assign(new Error("InternalError"), { name: "InternalError", $fault: "server", $metadata: { httpStatusCode: 500 } });
        }
        if (name.startsWith("DeleteObject")) {
          const keys = command.input?.Delete?.Objects?.map((o) => o.Key) ?? [command.input?.Key];
          if (keys.includes(target)) deleted = true;
        }
      });
      await captureServerLogsOrThrow(async () => {
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
        assert.equal(res.status, 500);
      });
      restoreS3();
      restoreS3 = undefined;
      assert.ok(!deleted, "a delete was sent for a file in an unknown state");
      assert.deepEqual(await getTestBucketObject(target), fs.readFileSync("test/images/orange-boy-icon.png"));
    });

    it("a promotion that was executed but whose retry got a 412 is undone, and the backup is kept", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const target = `${resourceKey}-cond-retry.png`;
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "cond-retry.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      // the promotion is executed, its response is lost and the retry of the SDK (same condition)
      // fails on the result of the first attempt
      let retried = false;
      const logs = await captureServerLogsOrThrow(async () => {
        restoreS3 = interceptS3(
          () => {},
          (command, response) => {
            if (
              command.constructor.name === "CopyObjectCommand" &&
              commandKey(command) === target &&
              String(command.input.CopySource).endsWith("-cond-retry.png.tmp") &&
              !String(command.input.CopySource).includes("-backup-") &&
              !retried
            ) {
              retried = true;
              throw s3PreconditionFailedError(2);
            }
            return response;
          }
        );
        await expectRequestError(
          () =>
            doPutFiles(httpClient, type, [
              { remotefileName: "cond-retry.png", localFilename: "test/images/avatar-black.png", attachmentKey, resourceHref },
            ]),
          500,
          "internal.server.error"
        );
      });
      restoreS3();
      restoreS3 = undefined;

      assert.ok(retried, "the promotion was not intercepted");
      assert.deepEqual(await getTestBucketObject(target), fs.readFileSync("test/images/orange-boy-icon.png"), "the original was not restored");
      // S3 may still execute the promotion later (unknown outcome): the backup is kept and logged
      const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
      assert.equal(leftovers.length, 1, `expected only the kept backup, got: ${leftovers.join(", ")}`);
      assert.match(leftovers[0], /-backup-cond-retry\.png\.tmp$/);
      assert.ok(logs.join("").includes(leftovers[0]), "the kept backup is not logged");
      assert.deepEqual(await getTestBucketObject(leftovers[0]), fs.readFileSync("test/images/orange-boy-icon.png"));
    });

    for (const interfere of [false, true]) {
      it(`a promotion after a forbidden HEAD (403) is conditional on the backed up state${interfere ? ": a concurrent change is not overwritten" : ""}`, async () => {
        const resourceHref = await createParty();
        const resourceKey = resourceHref.split("/").pop();
        const target = `${resourceKey}-cond-forbidden.png`;
        const attachmentKey = uuidv4();
        await uploadFilesAndCheck(httpClient, [
          { remotefileName: "cond-forbidden.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
        ]);
        const tmpBefore = new Set(await listTmpObjects());
        const foreign = fs.readFileSync("test/images/avatar-blue.png");

        let promoted = false;
        // the copy of a multipart object has another ETag than the object: the backup must not
        // be used as the condition of the promotion
        const copyResultOfMultipart = (command, response) =>
          command.constructor.name === "CopyObjectCommand" && String(command.input.CopySource).endsWith(`/${target}`)
            ? { ...response, CopyObjectResult: { ...response.CopyObjectResult, ETag: '"0123456789abcdef0123456789abcdef-2"' } }
            : response;
        restoreS3 = interceptS3(async (command) => {
          const name = command.constructor.name;
          if (name === "HeadObjectCommand" && commandKey(command) === target) {
            throw s3ForbiddenError();
          }
          if (
            name === "CopyObjectCommand" &&
            commandKey(command) === target &&
            String(command.input.CopySource).endsWith("-cond-forbidden.png.tmp") &&
            !String(command.input.CopySource).includes("-backup-") &&
            !promoted
          ) {
            promoted = true;
            assert.ok(command.input.IfMatch, "the promotion is not conditional");
            if (interfere) {
              await putTestBucketObject(target, foreign);
            }
          }
        }, copyResultOfMultipart);
        const upload = () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "cond-forbidden.png", localFilename: "test/images/avatar-black.png", attachmentKey, resourceHref },
          ]);
        if (interfere) {
          await captureServerLogsOrThrow(() => expectRequestError(upload, 500, "internal.server.error"));
        } else {
          assert.equal((await upload()).status, 200);
        }
        restoreS3();
        restoreS3 = undefined;

        assert.ok(promoted, "the promotion was not intercepted");
        assert.deepEqual(
          await getTestBucketObject(target),
          interfere ? foreign : fs.readFileSync("test/images/avatar-black.png")
        );
        await assertNoNewTmpFiles(tmpBefore);
      });
    }

    it("a delete after a forbidden HEAD (403) uses the ETag of the file, not the one of the probe copy", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "cond-probe.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-cond-probe.png`;
      const tmpBefore = new Set(await listTmpObjects());
      // HEAD forbidden, and the copies of the file get another ETag (as for a multipart object)
      restoreS3 = interceptS3(
        async (command) => {
          if (command.constructor.name === "HeadObjectCommand" && commandKey(command) === target) {
            throw s3ForbiddenError();
          }
        },
        (command, response) =>
          command.constructor.name === "CopyObjectCommand" && String(command.input.CopySource).endsWith(`/${target}`)
            ? { ...response, CopyObjectResult: { ...response.CopyObjectResult, ETag: '"0123456789abcdef0123456789abcdef-2"' } }
            : response
      );
      const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
      restoreS3();
      restoreS3 = undefined;
      assert.equal(res.status, 204);
      assert.deepEqual(await listObjectsWithPrefix(target), [], "the file was not deleted");
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a promotion without ETag in its result gets it also when the HEAD is forbidden", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const target = `${resourceKey}-no-etag.png`;
      restoreS3 = interceptS3(
        async (command) => {
          if (command.constructor.name === "HeadObjectCommand" && commandKey(command) === target) {
            throw s3ForbiddenError();
          }
        },
        (command, response) =>
          command.constructor.name === "CopyObjectCommand" && commandKey(command) === target
            ? { ...response, CopyObjectResult: { ...response.CopyObjectResult, ETag: undefined } }
            : response
      );
      const res = await doPutFiles(httpClient, type, [
        { remotefileName: "no-etag.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
      ]);
      restoreS3();
      restoreS3 = undefined;
      assert.equal(res.status, 200);
      assert.deepEqual(await getTestBucketObject(target), fs.readFileSync("test/images/avatar-black.png"));
    });

    it("a delete of a file that disappears before its backup is made succeeds without a delete", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "vanishing.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-vanishing.png`;
      let removed = false;
      restoreS3 = interceptS3(async (command) => {
        if (
          command.constructor.name === "CopyObjectCommand" &&
          String(command.input.CopySource).endsWith(`/${target}`) &&
          !removed
        ) {
          // removed by something else (e.g. a lifecycle rule) right before the backup
          removed = true;
          await deleteTestBucketObject(target);
        }
      });
      const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
      restoreS3();
      restoreS3 = undefined;
      assert.ok(removed, "the backup was not intercepted");
      assert.equal(res.status, 204);
    });

    it("a rollback after a refused delete of a multipart file removes the backup", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "multipart.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-multipart.png`;
      const tmpBefore = new Set(await listTmpObjects());
      // the file has a multipart ETag (its backup, a copy, gets another one), and the conditional
      // delete is refused: the file is unchanged, so the backup must be removed after the rollback
      const multipartEtag = '"0123456789abcdef0123456789abcdef-2"';
      restoreS3 = interceptS3(
        async (command) => {
          if (command.constructor.name === "DeleteObjectCommand" && commandKey(command) === target) {
            throw s3PreconditionFailedError();
          }
        },
        (command, response) =>
          command.constructor.name === "HeadObjectCommand" && commandKey(command) === target
            ? { ...response, ETag: multipartEtag }
            : response
      );
      await captureServerLogsOrThrow(async () => {
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
        assert.equal(res.status, 500);
        await assertNoNewTmpFiles(tmpBefore);
      });
      restoreS3();
      restoreS3 = undefined;
      assert.deepEqual(await getTestBucketObject(target), fs.readFileSync("test/images/orange-boy-icon.png"));
    });

    it("a rollback after a refused delete does not recreate the file when someone else deleted it", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "refused.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-refused.png`;
      const tmpBefore = new Set(await listTmpObjects());
      // the delete is refused by S3 (certainly not executed), and the file is deleted by someone
      // else before the rollback is finalized
      let refused = false;
      restoreS3 = interceptS3(async (command) => {
        if (command.constructor.name === "DeleteObjectCommand" && commandKey(command) === target && !refused) {
          refused = true;
          await deleteTestBucketObject(target);
          throw s3PreconditionFailedError();
        }
      });
      await captureServerLogsOrThrow(async () => {
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
        assert.equal(res.status, 500);
        await assertNoNewTmpFiles(tmpBefore); // the backup is removed
      });
      restoreS3();
      restoreS3 = undefined;
      assert.ok(refused, "the delete was not intercepted");
      assert.deepEqual(await listObjectsWithPrefix(target), [], "the file was recreated by the rollback");
    });

    it("a restore whose backup is missing logs that, not a concurrent change", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "lost-backup.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-lost-backup.png`;
      // the backup is removed (e.g. by a cleanup job) right after it was made
      let lostBackup;
      restoreS3 = interceptS3(
        () => {},
        async (command, response) => {
          if (
            command.constructor.name === "CopyObjectCommand" &&
            String(command.input.CopySource).endsWith(`/${target}`) &&
            String(commandKey(command)).includes("-backup-") &&
            !lostBackup
          ) {
            lostBackup = commandKey(command);
            await deleteTestBucketObject(lostBackup);
          }
          return response;
        }
      );
      const logs = await captureServerLogsOrThrow(async () => {
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}?dryRun=true` });
        assert.equal(res.status, 204);
        await new Promise((r) => setTimeout(r, 500)); // the rollback is undone after the response
      });
      restoreS3();
      restoreS3 = undefined;
      assert.ok(lostBackup, "the backup was not intercepted");
      const allLogs = logs.join("");
      assert.ok(allLogs.includes(`its backup ${lostBackup} is missing`), `the missing backup is not logged:\n${allLogs.slice(-2000)}`);
      assert.ok(!allLogs.includes(`${target} was changed by someone else`), "a concurrent change is blamed");
    });

    it("a delete of a file that is not readable (403 on HEAD and GET) leaves it (no backup possible) and is logged", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "unreadable.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-unreadable.png`;
      restoreS3 = interceptS3(async (command) => {
        const name = command.constructor.name;
        if ((name === "HeadObjectCommand" || name === "GetObjectCommand") && commandKey(command) === target) {
          throw s3ForbiddenError(name === "HeadObjectCommand" ? "Forbidden" : "AccessDenied");
        }
      });
      const logs = await captureServerLogsOrThrow(async () => {
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
        assert.equal(res.status, 204);
      });
      restoreS3();
      restoreS3 = undefined;
      assert.deepEqual(await getTestBucketObject(target), fs.readFileSync("test/images/orange-boy-icon.png"), "the file was deleted without backup");
      assert.ok(logs.join("").includes(`${target} is missing or not readable`), "leaving the file is not logged");
    });

    it("a promotion with an unknown outcome is undone also when the HEAD is forbidden", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const target = `${resourceKey}-nolist-timeout.png`;
      const tmpBefore = new Set(await listTmpObjects());
      // the HEAD of the target is forbidden; the promotion of the new file is executed, but its
      // response is lost
      let failed = false;
      const restoreIntercept = interceptS3(
        async (command) => {
          if (command.constructor.name === "HeadObjectCommand" && commandKey(command) === target) {
            throw s3ForbiddenError();
          }
        },
        (command, response) => {
          if (
            command.constructor.name === "CopyObjectCommand" &&
            commandKey(command) === target &&
            String(command.input.CopySource).endsWith("-nolist-timeout.png.tmp") &&
            !failed
          ) {
            failed = true;
            throw new Error("injected timeout after the promotion was executed");
          }
          return response;
        }
      );
      try {
        await captureServerLogsOrThrow(() =>
          expectRequestError(
            () =>
              doPutFiles(httpClient, type, [
                { remotefileName: "nolist-timeout.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
              ]),
            500,
            "internal.server.error"
          )
        );
      } finally {
        restoreIntercept();
      }
      assert.ok(failed, "the promotion was not intercepted");
      assert.deepEqual(await listObjectsWithPrefix(target), [], "the promoted new file was not removed");
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a request that writes the same file twice is refused with a 409", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const tmpBefore = new Set(await listTmpObjects());
      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            { remotefileName: "twice.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref },
            { remotefileName: "twice.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref },
          ]),
        409,
        "file.duplicate"
      );
      assert.deepEqual(await listObjectsWithPrefix(`${resourceKey}-twice`), []);
      await assertNoNewTmpFiles(tmpBefore);
    });

    for (const existing of [false, true]) {
      it(`a failed promotion does not undo a ${existing ? "change" : "file"} written by someone else (unknown outcome)`, async () => {
        const resourceHref = await createParty();
        const resourceKey = resourceHref.split("/").pop();
        const target = `${resourceKey}-cond-timeout.png`;
        const attachmentKey = uuidv4();
        if (existing) {
          await uploadFilesAndCheck(httpClient, [
            { remotefileName: "cond-timeout.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
          ]);
        }
        const tmpBefore = new Set(await listTmpObjects());
        const foreign = fs.readFileSync("test/images/avatar-blue.png");

        // the promotion reports an error (e.g. a timeout) without being executed, and someone else
        // writes the target in the meantime
        let interfered = false;
        const logs = await captureServerLogsOrThrow(async () => {
          restoreS3 = interceptS3(async (command) => {
            if (
              command.constructor.name === "CopyObjectCommand" &&
              commandKey(command) === target &&
              String(command.input.CopySource).endsWith("-cond-timeout.png.tmp") &&
              !String(command.input.CopySource).includes("-backup-") &&
              !interfered
            ) {
              interfered = true;
              await putTestBucketObject(target, foreign);
              throw new Error("injected timeout of the promotion");
            }
          });
          await expectRequestError(
            () =>
              doPutFiles(httpClient, type, [
                { remotefileName: "cond-timeout.png", localFilename: "test/images/avatar-black.png", attachmentKey, resourceHref },
              ]),
            500,
            "internal.server.error"
          );
        });
        restoreS3();
        restoreS3 = undefined;

        assert.ok(interfered, "the promotion was not intercepted");
        assert.deepEqual(await getTestBucketObject(target), foreign, "the content of someone else was undone");
        const allLogs = logs.join("");
        assert.ok(allLogs.includes(`${target} is left as is`), "leaving the target is not logged");
        const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
        if (existing) {
          // the original is kept as the logged backup
          assert.equal(leftovers.length, 1, `expected only the kept backup, got: ${leftovers.join(", ")}`);
          assert.match(leftovers[0], /-backup-cond-timeout\.png\.tmp$/);
          assert.ok(allLogs.includes(leftovers[0]), "the kept backup is not logged");
          assert.deepEqual(await getTestBucketObject(leftovers[0]), fs.readFileSync("test/images/orange-boy-icon.png"));
        } else {
          assert.deepEqual(leftovers, []);
        }
      });
    }

    it("a delete does not remove content written by someone else in the meantime", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const target = `${resourceKey}-cond-delete.png`;
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "cond-delete.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const newer = fs.readFileSync("test/images/avatar-blue.png");

      let interfered = false;
      await captureServerLogsOrThrow(async () => {
        restoreS3 = interceptS3(async (command) => {
          if (
            command.constructor.name === "DeleteObjectCommand" &&
            commandKey(command) === target &&
            command.input.IfMatch &&
            !interfered
          ) {
            interfered = true;
            await putTestBucketObject(target, newer);
          }
        });
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
        assert.equal(res.status, 500);
      });
      restoreS3();
      restoreS3 = undefined;

      assert.ok(interfered, "the delete was not intercepted");
      // also the undo after the rollback leaves it (it is not as the request left it)
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(await getTestBucketObject(target), newer, "the newer content was removed or overwritten");
    });

    it("a dryRun delete restores the deleted file on S3", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "dry-delete.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}?dryRun=true` });
      assert.equal(res.status, 204);

      await assertNoNewTmpFiles(tmpBefore);
      assert.deepEqual(await getTestBucketObject(`${resourceKey}-dry-delete.png`), fs.readFileSync("test/images/orange-boy-icon.png"));
    });

    it("a dryRun delete restores the deleted file without the s3:ListBucket permission (403 for missing objects)", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "dry-nolist.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      restoreS3 = emulateMissingListBucketPermission();
      const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}?dryRun=true` });
      assert.equal(res.status, 204);
      // the rollback is undone in the afterRequest hook (still without ListBucket permission)
      await assertNoNewTmpFiles(tmpBefore);
      restoreS3();
      restoreS3 = undefined;

      assert.deepEqual(await getTestBucketObject(`${resourceKey}-dry-nolist.png`), fs.readFileSync("test/images/orange-boy-icon.png"));
    });

    it("a client abort after the files were promoted undoes the S3 changes", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "abort.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      const files = [
        { remotefileName: "abort.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref },
        { remotefileName: "abort-new.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref },
      ];
      const form = new FormData();
      form.append("body", JSON.stringify(createUploadBody(files)));
      files.forEach((f) => form.append("data", fs.createReadStream(f.localFilename), f.remotefileName));

      /** @type {undefined | (() => void)} */
      let abortClient;
      let promoted = false;
      // the removal of the tmp files is the last step of the handler: the files were promoted
      restoreS3 = interceptS3(async (command) => {
        const keys = command.input?.Delete?.Objects?.map((o) => o.Key) ?? [];
        if (command.constructor.name === "DeleteObjectsCommand" && keys.some((k) => k.endsWith("-abort.png.tmp")) && !promoted) {
          promoted = true;
          abortClient?.();
          await new Promise((r) => setTimeout(r, 300));
        }
      });

      const logs = await captureServerLogsOrThrow(async () => {
        await new Promise((resolve) => {
          const req = http.request({
            method: "POST",
            host: "localhost",
            port: 5000,
            path: `${type}/attachments`,
            headers: form.getHeaders(),
          });
          abortClient = () => {
            req.destroy();
            resolve();
          };
          req.on("error", () => resolve());
          req.on("response", (r) => r.resume());
          form.pipe(req);
        });
        // give the server time to finish the request and the rollback
        await new Promise((r) => setTimeout(r, 1000));
      });
      assert.ok(promoted, "the files were never promoted");

      restoreS3();
      restoreS3 = undefined;
      await assertNoNewTmpFiles(tmpBefore);
      assert.deepEqual(await getTestBucketObject(`${resourceKey}-abort.png`), fs.readFileSync("test/images/orange-boy-icon.png"));
      assert.deepEqual(await listObjectsWithPrefix(resourceKey), [`${resourceKey}-abort.png`]);
      assert.deepEqual(logs.filter((l) => l.includes("[finalize]")), [], "unexpected finalization problems");
    });

    /** number of advisory locks held by the fence connections (see attachmentsPlugin) */
    async function countFenceLocks() {
      const { Client } = require("pg");
      const client = new Client({ host: "localhost", port: 15435, database: "postgres", user: "postgres", password: "postgres" });
      await client.connect();
      try {
        const { rows } = await client.query(
          `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
           WHERE l.locktype = 'advisory' AND a.application_name = 'sri4node-attachments-fence'`
        );
        return rows[0].n;
      } finally {
        await client.end();
      }
    }

    it("a request that waits too long for a fence fails with 503 file.busy instead of hanging", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "busy.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-busy.png`;
      // another session holds the fence of the file (e.g. a request in a cycle PostgreSQL does not see)
      const { Client } = require("pg");
      const holder = new Client({ host: "localhost", port: 15435, database: "postgres", user: "postgres", password: "postgres" });
      await holder.connect();
      try {
        await holder.query("SELECT pg_advisory_lock(hashtext($1), hashtext($2))", [
          "sri4node-attachments-fence",
          `tests3bucket/${target}`,
        ]);
        const started = Date.now();
        await expectRequestError(
          () => httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` }),
          503,
          "file.busy"
        );
        assert.ok(Date.now() - started >= 4500, "the request did not wait for the fence");
      } finally {
        await holder.query("SELECT pg_advisory_unlock_all()");
        await holder.end();
      }
      assert.deepEqual(await getTestBucketObject(target), fs.readFileSync("test/images/orange-boy-icon.png"));
      // the fence connection of the failed request is released (no fence lock left)
      for (let attempt = 0; attempt < 20 && (await countFenceLocks()) !== 0; attempt++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(await countFenceLocks(), 0);
    });

    it("a batch that changes the same attachment twice and then fails restores the original and releases the fence", async () => {
      const targetHref = await createParty();
      const targetKey = targetHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "repeat.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref: targetHref },
      ]);
      const sourceHref = await createParty();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "src-a.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref: sourceHref },
        { remotefileName: "src-b.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref: sourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      const copyTo = (source) => ({
        href: `${type}/attachments/copy`,
        verb: "POST",
        body: createUploadBody([
          { remotefileName: "repeat.png", attachmentKey: existingKey, resourceHref: targetHref, urlToCopy: `${sourceHref}/attachments/${source}` },
        ]),
      });
      // sub-lists run one after the other (each in a savepoint of the batch transaction):
      // original -> src-a -> src-b, then a failing request rolls back the whole batch
      const res = await httpClient.post({
        path: `${type}/batch`,
        body: [
          [copyTo("src-a.png")],
          [copyTo("src-b.png")],
          [{ href: `${type}/${uuidv4()}`, verb: "PUT", body: { type: "not-a-valid-type", name: "x", status: "active" } }],
        ],
      });
      assert.ok(res.status >= 400, `the batch should fail, got ${res.status}: ${JSON.stringify(res.body)}`);
      // both copies were executed (so there is something to undo), only the last request failed
      const statuses = res.body.map((r) => r.status);
      assert.deepEqual(statuses.slice(0, 2), [200, 200], `unexpected batch results: ${JSON.stringify(res.body)}`);
      assert.ok(statuses[2] >= 400, `unexpected batch results: ${JSON.stringify(res.body)}`);

      await assertNoNewTmpFiles(tmpBefore);
      // both changes are undone in reverse order: the original is back
      assert.deepEqual(await getTestBucketObject(`${targetKey}-repeat.png`), fs.readFileSync("test/images/orange-boy-icon.png"));
      // the fence is released
      for (let attempt = 0; attempt < 20 && (await countFenceLocks()) > 0; attempt++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(await countFenceLocks(), 0, "fence locks are still held");
    });

    it("parallel requests of a batch that change the same attachment are serialized, a rollback restores the original", async () => {
      const targetHref = await createParty();
      const targetKey = targetHref.split("/").pop();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "parallel.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref: targetHref },
      ]);
      const sourceHref = await createParty();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "par-a.png", localFilename: "test/images/avatar-black.png", attachmentKey: uuidv4(), resourceHref: sourceHref },
        { remotefileName: "par-b.png", localFilename: "test/images/avatar-blue.png", attachmentKey: uuidv4(), resourceHref: sourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      // A's promotion is executed by S3 but its response is slow; B only starts working on S3 once
      // A's content is in place, so without serialization B backs up A's (intermediate) content
      const promotedA = signal();
      restoreS3 = interceptS3(
        async (command) => {
          const isTmpCopyOfB =
            command.constructor.name === "CopyObjectCommand" &&
            String(command.input?.CopySource ?? "").endsWith("-par-b.png") &&
            String(commandKey(command)).endsWith(".tmp");
          if (isTmpCopyOfB) {
            // bounded: with serialization B may get the lock first, then A waits for B
            await Promise.race([promotedA.promise, new Promise((r) => setTimeout(r, 1500))]);
          }
        },
        async (command, response) => {
          const isPromotion =
            command.constructor.name === "CopyObjectCommand" &&
            commandKey(command) === `${targetKey}-parallel.png` &&
            String(command.input?.CopySource ?? "").endsWith(".tmp");
          if (isPromotion && command.input?.Metadata && !promotedA.done) {
            promotedA.done = true;
            promotedA.resolve();
            await new Promise((r) => setTimeout(r, 800));
          }
          return response;
        }
      );

      const copyTo = (source) => ({
        href: `${type}/attachments/copy`,
        verb: "POST",
        body: createUploadBody([
          { remotefileName: "parallel.png", attachmentKey: existingKey, resourceHref: targetHref, urlToCopy: `${sourceHref}/attachments/${source}` },
        ]),
      });
      // the first sub-list runs A and B in parallel (same transaction), the second one fails
      const res = await httpClient.post({
        path: `${type}/batch`,
        body: [
          [copyTo("par-a.png"), copyTo("par-b.png")],
          [{ href: `${type}/${uuidv4()}`, verb: "PUT", body: { type: "not-a-valid-type", name: "x", status: "active" } }],
        ],
      });
      const statuses = res.body.map((r) => r.status);
      assert.deepEqual(statuses.slice(0, 2), [200, 200], `unexpected batch results: ${JSON.stringify(res.body)}`);
      assert.ok(statuses[2] >= 400, `unexpected batch results: ${JSON.stringify(res.body)}`);

      restoreS3();
      restoreS3 = undefined;
      await assertNoNewTmpFiles(tmpBefore);
      assert.deepEqual(await getTestBucketObject(`${targetKey}-parallel.png`), fs.readFileSync("test/images/orange-boy-icon.png"));
    });

    it("a request waits until the S3 rollback of a previous request is finished (fence)", async () => {
      const sourceHref = await createParty();
      const sourceKey = sourceHref.split("/").pop();
      const targetHref = await createParty();
      const existingKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "fenced.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: existingKey, resourceHref: sourceHref },
      ]);
      const tmpBefore = new Set(await listTmpObjects());

      // request A (dryRun) overwrites fenced.png; the restore after its rollback is slow
      const restoring = signal();
      restoreS3 = interceptS3(async (command) => {
        const isRestore =
          command.constructor.name === "CopyObjectCommand" &&
          commandKey(command) === `${sourceKey}-fenced.png` &&
          String(command.input?.CopySource ?? "").includes("-backup-fenced.png");
        if (isRestore) {
          restoring.resolve();
          await new Promise((r) => setTimeout(r, 800));
        }
      });
      const responseA = await doPutFiles(
        httpClient,
        type,
        [{ remotefileName: "fenced.png", localFilename: "test/images/avatar-black.png", attachmentKey: existingKey, resourceHref: sourceHref }],
        "dryRun=true"
      );
      assert.equal(responseA.status, 200);

      // request B copies fenced.png while A is restoring it (A's transaction already ended):
      // B must wait for the restore, otherwise it copies the content of the rolled back request
      await restoring.promise;
      const responseB = await httpClient.post({
        path: `${type}/attachments/copy`,
        body: createUploadBody([
          { attachmentKey: uuidv4(), resourceHref: targetHref, urlToCopy: `${sourceHref}/attachments/fenced.png` },
        ]),
      });
      assert.equal(responseB.status, 200);

      restoreS3();
      restoreS3 = undefined;
      const downloaded = await doGetStream(httpClient, `${targetHref}/attachments/fenced.png`);
      await checkStreamEqual(downloaded, fs.createReadStream("test/images/orange-boy-icon.png"));
      await assertNoNewTmpFiles(tmpBefore);
    });

    it("a delete that reported an error but was executed is restored, and its backup is kept", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "late-delete.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);
      const target = `${resourceKey}-late-delete.png`;
      const tmpBefore = new Set(await listTmpObjects());

      // the delete is executed by S3, but the client gets an error (e.g. a timeout)
      let failed = false;
      restoreS3 = interceptS3(
        () => {},
        (command, response) => {
          // a single conditional DeleteObject (see conditionalWrites), or DeleteObjects
          const keys = command.input?.Delete?.Objects?.map((o) => o.Key) ?? [command.input?.Key];
          if (command.constructor.name.startsWith("DeleteObject") && keys.includes(target) && !failed) {
            failed = true;
            throw new Error("injected error after the delete was executed");
          }
          return response;
        }
      );

      const logs = await captureServerLogsOrThrow(async () => {
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
        assert.equal(res.status, 500);
      });
      assert.ok(failed, "injected failure was never triggered");

      restoreS3();
      restoreS3 = undefined;
      // restored, but S3 may still execute the delete later: the backup is kept and logged
      assert.deepEqual(await getTestBucketObject(target), fs.readFileSync("test/images/orange-boy-icon.png"));
      const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
      assert.equal(leftovers.length, 1, `expected only the kept backup, got: ${leftovers.join(", ")}`);
      const [backup] = leftovers;
      assert.match(backup, /-backup-late-delete\.png\.tmp$/);
      assert.ok(logs.join("").includes(backup), "the kept backup is not logged");
      assert.deepEqual(await getTestBucketObject(backup), fs.readFileSync("test/images/orange-boy-icon.png"));
    });

    it("upload + copy in one request where the last one fails leaves no tmp files", async () => {
      const body = { type: "person", name: "test user", status: "active" };
      const [resourceKey, key1, key2, key3, key4] = Array.from({ length: 5 }, () => uuidv4());
      const resourceHref = `${type}/${resourceKey}`;
      assert.equal((await httpClient.put({ path: resourceHref, body })).status, 201);

      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "existing.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey: key1, resourceHref },
      ]);

      const tmpBefore = new Set(await listTmpObjects());
      await expectRequestError(
        () =>
          doPutFiles(httpClient, type, [
            // copy -> creates a tmp file
            { remotefileName: "copy.png", urlToCopy: `${resourceHref}/attachments/existing.png`, attachmentKey: key2, resourceHref },
            // upload -> creates a tmp file
            { remotefileName: "new.png", localFilename: "test/images/avatar-black.png", attachmentKey: key3, resourceHref },
            // same name as existing, different key -> fails
            { remotefileName: "existing.png", localFilename: "test/images/avatar-blue.png", attachmentKey: key4, resourceHref },
          ]),
        409,
        "file.already.exists"
      );
      const leftovers = (await listTmpObjects()).filter((k) => !tmpBefore.has(k));
      assert.deepEqual(leftovers, [], `tmp files not cleaned up: ${leftovers.join(", ")}`);

      // nothing of the failed request may be visible
      assert.equal((await httpClient.get({ path: `${resourceHref}/attachments/copy.png` })).status, 404);
      assert.equal((await httpClient.get({ path: `${resourceHref}/attachments/new.png` })).status, 404);
    });

    it("a stream error after a failed tmp upload does not crash the process", async () => {
      const resourceHref = await createParty();
      const tmpBefore = new Set(await listTmpObjects());
      /** @type {Error[]} */
      const uncaught = [];
      const onUncaught = (err) => uncaught.push(err);
      process.on("uncaughtException", onUncaught);

      let failed = false;
      restoreS3 = interceptS3((command) => {
        if (String(commandKey(command)).endsWith(".tmp")) {
          failed = true;
          throw new Error("injected tmp upload failure");
        }
      });

      try {
        await sendPartialMultipartAndAbort({
          baseUrl: "http://localhost:5000", // must match the port of the test server / httpClient
          uploadPath: `/${type.replace(/^\//, "")}/attachments`,
          resourceHref: `/${resourceHref.replace(/^\//, "")}`,
        });
        await new Promise((r) => setTimeout(r, 1000));
        assert.ok(failed, "injected failure was never triggered");
        assert.deepEqual(uncaught.map((e) => e.message), [], "uncaught stream error");
        restoreS3();
        restoreS3 = undefined;
        await assertNoNewTmpFiles(tmpBefore);
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    });

    it("a client abort while draining file parts after a failed tmp upload does not crash the process", async () => {
      const resourceHref = await createParty();
      const tmpBefore = new Set(await listTmpObjects());
      /** @type {Error[]} */
      const uncaught = [];
      const onUncaught = (err) => uncaught.push(err);
      process.on("uncaughtException", onUncaught);

      let failed = false;
      restoreS3 = interceptS3(async (command) => {
        if (String(commandKey(command)).endsWith("-first.png.tmp")) {
          failed = true;
          throw new Error("injected tmp upload failure");
        }
        if (command.constructor.name === "DeleteObjectsCommand") {
          // keep the cleanup pending while the next file part is drained and the client aborts
          await new Promise((r) => setTimeout(r, 1500));
        }
      });

      try {
        await sendPartialMultipartAndAbort({
          baseUrl: "http://localhost:5000", // must match the port of the test server / httpClient
          uploadPath: `/${type.replace(/^\//, "")}/attachments`,
          resourceHref: `/${resourceHref.replace(/^\//, "")}`,
          leadingFiles: [{ name: "first.png", size: 1024 }],
          waitBeforePartialMs: 300,
          bytesBeforeAbort: 1024 * 1024,
          waitBeforeAbortMs: 300,
        });
        await new Promise((r) => setTimeout(r, 2000));
        assert.ok(failed, "injected failure was never triggered");
        assert.deepEqual(uncaught.map((e) => e.message), [], "uncaught stream error");
        restoreS3();
        restoreS3 = undefined;
        await assertNoNewTmpFiles(tmpBefore);
      } finally {
        process.off("uncaughtException", onUncaught);
      }
    });

    it("objects that S3 could not delete are logged", async () => {
      const resourceHref = await createParty();
      const resourceKey = resourceHref.split("/").pop();
      const attachmentKey = uuidv4();
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: "undeletable.png", localFilename: "test/images/orange-boy-icon.png", attachmentKey, resourceHref },
      ]);

      // DeleteObjects does not fail when single keys can not be deleted, it reports them in Errors
      restoreS3 = interceptS3(
        () => {},
        (command, response) => {
          if (command.constructor.name !== "DeleteObjectsCommand") return response;
          return {
            ...response,
            Deleted: [],
            Errors: command.input.Delete.Objects.map(({ Key }) => ({
              Key,
              Code: "AccessDenied",
              Message: "injected delete failure",
            })),
          };
        }
      );

      // the attachment itself is deleted with a conditional DeleteObject (see conditionalWrites),
      // its backup is removed with DeleteObjects after the commit
      const { logs, error, failed } = await captureServerErrorLogs(async () => {
        const res = await httpClient.delete({ path: `${resourceHref}/attachments/${attachmentKey}` });
        assert.equal(res.status, 204);
        await new Promise((r) => setTimeout(r, 300)); // the backup is removed after the response
      });
      if (failed) throw error;
      restoreS3();
      restoreS3 = undefined;

      const leftBehindLogs = logs.filter(
        (l) =>
          l.includes("could not be deleted") &&
          l.includes("-backup-undeletable.png.tmp") &&
          l.includes("AccessDenied")
      );
      assert.equal(leftBehindLogs.length, 1, `expected one log of the left behind object, got:\n${logs.join("")}`);
    });

  });

  describe("download errors", function () {
    this.timeout(15000);
    /** @type {undefined | (() => void)} */
    let restoreS3;
    afterEach(() => {
      restoreS3?.();
      restoreS3 = undefined;
    });

    async function createPartyWithAttachment(filename) {
      const resourceHref = `${type}/${uuidv4()}`;
      const res = await httpClient.put({
        path: resourceHref,
        body: { type: "person", name: "test user", status: "active" },
      });
      assert.equal(res.status, 201);
      await uploadFilesAndCheck(httpClient, [
        { remotefileName: filename, localFilename: "test/images/orange-boy-icon.png", attachmentKey: uuidv4(), resourceHref },
      ]);
      return resourceHref;
    }

    /**
     * Replaces the body of the next S3 GetObject response by a stream that sends one chunk and
     * then never ends by itself: afterFirstChunk decides what happens next.
     * @param {(body: Readable) => void} afterFirstChunk
     * @returns {{ body?: Readable }}
     */
    function replaceDownloadBody(afterFirstChunk) {
      /** @type {{ body?: Readable }} */
      const state = {};
      restoreS3 = interceptS3(
        () => {},
        (command, response) => {
          if (command.constructor.name !== "GetObjectCommand" || state.body) return response;
          response.Body?.destroy?.(); // the real body is not used
          const body = new Readable({ read() {} });
          body.push(Buffer.alloc(64 * 1024, 0x42));
          state.body = body;
          afterFirstChunk(body);
          return { ...response, Body: body };
        }
      );
      return state;
    }

    it("an S3 read error during a download is logged as a server error", async () => {
      const resourceHref = await createPartyWithAttachment("broken.png");
      const state = replaceDownloadBody((body) =>
        setTimeout(() => body.destroy(new Error("injected S3 read failure")), 200)
      );

      let reqId;
      const { error, failed, logs } = await captureServerErrorLogs(async () => {
        const res = await httpClient.get({ path: `${resourceHref}/attachments/broken.png`, streaming: true });
        assert.equal(res.status, 200);
        reqId = res.headers["vsko-req-id"];
        try {
          await getStreamAsBuffer(res.body);
        } finally {
          // the server destroys the connection before it logs the error
          await new Promise((r) => setTimeout(r, 300));
        }
      });
      assert.ok(state.body, "S3 response body was never replaced");
      assert.ok(failed, "download should not succeed");
      assert.equal(error?.code, "streaming.body.read.failed", `unexpected error: ${error?.message ?? error}`);
      assert.ok(reqId, "missing vsko-req-id header");
      assertErrorInServerLogs(logs, reqId, 500, "download.failed");
    });

    it("a premature close of the S3 source during a download is logged as a server error", async () => {
      const resourceHref = await createPartyWithAttachment("truncated.png");
      // the S3 body closes before its end, without emitting an error
      const state = replaceDownloadBody((body) => setTimeout(() => body.destroy(), 200));

      let reqId;
      const { error, failed, logs } = await captureServerErrorLogs(async () => {
        const res = await httpClient.get({ path: `${resourceHref}/attachments/truncated.png`, streaming: true });
        assert.equal(res.status, 200);
        reqId = res.headers["vsko-req-id"];
        try {
          await getStreamAsBuffer(res.body);
        } finally {
          // the server destroys the connection before it logs the error
          await new Promise((r) => setTimeout(r, 300));
        }
      });
      assert.ok(state.body, "S3 response body was never replaced");
      assert.ok(failed, "download should not succeed");
      assert.equal(error?.code, "streaming.body.read.failed", `unexpected error: ${error?.message ?? error}`);
      assert.ok(reqId, "missing vsko-req-id header");
      assertErrorInServerLogs(logs, reqId, 500, "download.failed");
    });

    it("a client abort during a download is not logged as a server error", async () => {
      const resourceHref = await createPartyWithAttachment("aborted.png");
      // the S3 body stays open: the download is still running when the client aborts
      const state = replaceDownloadBody(() => {});

      let reqId;
      const logs = await captureServerLogsOrThrow(async () => {
        await new Promise((resolve, reject) => {
          const req = http.get(
            new URL(`${resourceHref}/attachments/aborted.png`, "http://localhost:5000"),
            (res) => {
              reqId = res.headers["vsko-req-id"];
              res.once("data", () => {
                req.destroy(); // client abort
                resolve();
              });
            }
          );
          req.on("error", (err) => (reqId ? resolve() : reject(err)));
        });
        // give the server time to notice the abort and finish the request
        await new Promise((r) => setTimeout(r, 500));
      });

      assert.ok(state.body, "S3 response body was never replaced");
      assert.ok(state.body.destroyed, "server did not stop reading from S3 after the client abort");
      assert.ok(reqId, "missing vsko-req-id header");
      const errorLogs = logs.filter(
        (l) => l.includes(reqId) && /Error in streaming request|download\.failed|status: 500/.test(l)
      );
      assert.deepEqual(errorLogs, [], "client abort logged as server error");
    });

    it("a client abort while the S3 request is pending is not logged as a server error", async () => {
      const resourceHref = await createPartyWithAttachment("pending.png");

      /** @type {undefined | (() => void)} */
      let abortClient;
      let getObjectCalled = false;
      /** @type {undefined | import("stream").Readable} */
      let s3Body;
      restoreS3 = interceptS3(
        async (command) => {
          if (command.constructor.name === "GetObjectCommand" && !getObjectCalled) {
            getObjectCalled = true;
            abortClient?.(); // the client disconnects while GetObject is pending
            await new Promise((r) => setTimeout(r, 300));
          }
        },
        (command, response) => {
          if (command.constructor.name === "GetObjectCommand" && !s3Body) {
            s3Body = response.Body;
          }
          return response;
        }
      );

      const logs = await captureServerLogsOrThrow(async () => {
        await new Promise((resolve) => {
          const req = http.get(
            new URL(`${resourceHref}/attachments/pending.png`, "http://localhost:5000"),
            (res) => res.resume()
          );
          abortClient = () => {
            req.destroy();
            resolve();
          };
          req.on("error", () => resolve());
        });
        // give the server time to finish the request
        await new Promise((r) => setTimeout(r, 800));
      });

      assert.ok(getObjectCalled, "GetObject was never called");
      const errorLogs = logs.filter((l) =>
        /error during stream pipeline|the download failed|Error in streaming request|download\.failed/.test(l)
      );
      assert.deepEqual(errorLogs, [], "client abort logged as server error");
      // an unconsumed S3 body keeps its connection to S3 busy
      assert.ok(s3Body?.destroyed, "the S3 response body was not destroyed");
    });

    ["HeadObjectCommand", "GetObjectCommand"].forEach((commandName) => {
      it(`a ${commandName} that fails after the client disconnected is not logged as a server error`, async () => {
        const resourceHref = await createPartyWithAttachment("pending-fail.png");

        /** @type {undefined | (() => void)} */
        let abortClient;
        let failed = false;
        restoreS3 = interceptS3(async (command) => {
          if (command.constructor.name === commandName && !failed) {
            failed = true;
            abortClient?.(); // the client disconnects while the S3 call is pending
            await new Promise((r) => setTimeout(r, 300));
            throw new Error(`injected ${commandName} failure`);
          }
        });

        const logs = await captureServerLogsOrThrow(async () => {
          await new Promise((resolve) => {
            const req = http.get(
              new URL(`${resourceHref}/attachments/pending-fail.png`, "http://localhost:5000"),
              (res) => res.resume()
            );
            abortClient = () => {
              req.destroy();
              resolve();
            };
            req.on("error", () => resolve());
          });
          // give the server time to finish the request
          await new Promise((r) => setTimeout(r, 800));
        });

        assert.ok(failed, `${commandName} was never called`);
        const errorLogs = logs.filter((l) =>
          /error during stream pipeline|the download failed|Error in streaming request|download\.failed/.test(l)
        );
        assert.deepEqual(errorLogs, [], "client abort logged as server error");
      });
    });
  });
};


// TODO: check if mimetype is set as expected

// TODO : test security??

// TODO : Define resource with S3 and file storage to test both
// TODO : When BLOB database storage is implemented, also add a resource on that with tests
// TODO : Implement + check after & before function (with database access) on GET, PUT and DELETE.
// TODO : add test for filename with special characters (check originalFilename and filename).
