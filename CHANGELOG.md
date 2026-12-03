# Changelog

## v3.0.0 - 1 December 2026
Major version because of breaking changes (see the BREAKING and "requires" entries below): add `attachments.plugin` to `sriConfig.plugins`, customRouteForPreSignedUpload is removed, the GET (json) and DELETE routes only match UUID attachment keys, and newer versions of sri4node, sri4node-security-api and the AWS SDK are required. Conditional S3 writes (`conditionalWrites`, default true) need AWS S3.
- updated libraries and adapted code accordingly
- cleanup of temp S3 files in case of errors (also when one of several copies fails)
- a failing rename of uploaded/copied files is undone: already renamed new files are removed and overwritten files are restored (also when S3 reported an error for a copy that was executed anyway)
- writes and deletes of the same S3 files by concurrent requests are serialized (PostgreSQL advisory locks), so a rollback never deletes or overwrites the files of another request, and the unique filename check can not be bypassed by concurrent requests
- requires @aws-sdk/client-s3 and @aws-sdk/lib-storage >= 3.1178.0 (conditional writes)
- requires sri4node >= v2.3.50 and sri4node-security-api >= v2.3.13 (see README)
- S3 changes are undone when the database transaction is rolled back after the handler (dryRun, client abort, failing batch), and the files stay locked until that is done: add `attachments.plugin` to `sriConfig.plugins` (see README)
- a client abort during a download results in a 499 (debug logging only) instead of a 500 error, S3 read errors during a download are still reported as 500
- every backup of an overwritten or deleted file is logged as soon as it is made, before the file is changed (recoverable by hand after a crash), and after a lost fence connection a rollback keeps the backups instead of undoing (see README for the known residual risks)
- writes to attachment files (promotion, delete and the undo after a rollback) are conditional S3 requests (`If-Match` / `If-None-Match`), so they never overwrite or remove content changed by someone else in the meantime, also not when S3 executes them late: new option `conditionalWrites` (default true, needs AWS S3 and s3:GetObject); a request whose condition is not sent by the installed SDK fails instead of writing unconditionally
- a delete of an attachment fails (500 `delete.failed`) when S3 reports that the file could not be deleted (DeleteObjects reports this per object, without an error), instead of reporting success
- a request that writes the same file more than once (two uploads or copies to the same resource and filename) is refused with 409 `file.duplicate`
- the wait for a file that another request is changing is bounded by the new option `fenceLockTimeoutMs` (default 60000): it fails with 503 `file.busy` instead of possibly hanging in a cycle PostgreSQL does not detect
- removed unused @aws-sdk/s3-presigned-post dependency
- removed obsolete and unused customRouteForPreSignedUpload function
- BREAKING: customRouteForGet and customRouteForDelete (`/:key/attachments/:attachmentKey`) only match UUID attachment keys (lowercase hex), other keys get a 404
- fixed ambiguous customRouteForDownload url pattern, side effect is that uuid-like names (36 hex/dash characters, any case, since Express routing is case-insensitive) are no longer downloadable by name
- a lot of new test cases

## v2.3.6 - 12 February 2026
Added optional new parameter for customRouteForDownload: getCacheHeaders, a function that is called to allow the client to set caching headers based on sriRequest.

## v2.3.5 - 13 Januari 2026
Use the newly exposed "check" of sri4node-security to be able to configure the new security plugin "useIsPartOfInsteadOfLocalCheck" option to get raw resources from security resolved with /ispartof (needed when local resolving is nog possible as in persons-api-sri4node)

## v2.3.4 - 15 October 2025
Allow connecting to s3 buckets without access keys (so use the IAM role)

## v2.3.3 - 28 August 2025

### Fixed

- Attachments plugin streaming race condition when connection is terminated before the download has started, leaving the connection/request open for ever.

## v2.3.2 - 3 May 2024

### Fixed

- File upload: allow special characters in the filename (see busboy config defParamCharset)

## version 2.3.1 (20-12-2023)
New features: 
* allow file-less attachments
* optional new parameter for customRouteForDownload: checkDownload, a function that is called to allow the client to check and abort the download, like in cases where it belongs to a deleted node
  
## version 2.3.0 (14-09-2023)
Adapted to sri4node 2.3 + big refactor + dockerized testsuite using localstack.
