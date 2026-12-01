# sri4node-attachments

Support module to easily add support for attachments (BLOBs) on [SRI](https://github.com/katholiek-onderwijs-vlaanderen/sri)
resources implemented with [sri4node](https://github.com/katholiek-onderwijs-vlaanderen/sri4node).
Currently supports storing attachments on Amazon S3.
This is sri4node-attachments 2.0 for sri4node > 2.3.18. it hooks into (recent) busboy's streaming handlers from sri4node

## Example

The examples below are assumed from an `/activities` API

```javascript
// First configure the module
//
const sri4nodeAttachments = require('sri4node-attachments');
const attachments = sri4nodeAttachments.configure({
  s3key: process.env.S3_KEY,
  s3secret: process.env.S3_SECRET,
  s3bucket: process.env.S3_BUCKET,
  s3region: 'eu-central-1',
  maxRetries: 3,
  createBucketIfNotExists: true, //optional, if true, creates the bucket if it doesnt exist yet.
  checkFileExistence: true, // optional, checks if the file already exists in s3
  conditionalWrites: true, // optional (default true), see below
  fenceLockTimeoutMs: 60000 // optional (default 60000), the maximum wait for a file another request is changing (503 file.busy)
});
//
// Then pass the attachments plugin with your resource, and add its sri4node plugin
// (it undoes the S3 changes when the database transaction is rolled back, see below)
//
plugins: [
  attachments.plugin,
],
resources: [
  require('./resources/activities.js')(attachments),
]

//
//Signatures of the callback/handler functions
//
const uploadFile = async function (tx, sriRequest, file) {
  ...
}

const getFileName = async function (tx, sriRequest, resourceKey, attachmentKey) {
  let resource = .....

  return resource.filename;
}

const deleteFile = async function (tx, sriRequest, resourceKey, attachmentKey) {
  ...
}

const getAttJson = async function (tx, sriRequest, resourceKey, attachmentKey) {
  ....
  return json;
}

//
// In your sri4node resource configuration
//
...
customRoutes: [
  attachments.customRouteForUpload(uploadFile),  //uploadFile is a function that will be called ONCE FOR EACH FILE that has been uploaded on s3.
  attachments.customRouteForDownload(checkDownload), //checkDownload is a function that is called to allow the client to check and abort the download, like in cases where it belongs to a deleted node
  attachments.customRouteForDelete(getFileName, deleteFile),  //getFileName is a function that is called to retrieve the filename from the database. deleteFile is a function that will be called once the file is deleted on s3
  attachments.customRouteForGet(getAttJson) //getAttJson is a function that gets the JSON of an attachment resource.
]
...
```

Next you can use `POST` on `/activities/attachments/` to create and update attachments.
Any filename can be used. The attachement is associated with `/activities/{guid}`
And you can do `GET` on `/activities/{guid}/attachments/filename.jpg` to retrieve/download your attachment.
Each attachment that you POST will need a BODY JSON file/string, containing at least the filename (to link the json with the file that is being uploaded) and a key.
It is also possible to upload 'Attachments' that do not have files, such as hyperlinks, plain text files, .... these 'attachments' will not be uploaded to s3, but will be calling the filehandler as well.
The /attachments POST handler should be seen as a batch operation with a transaction. If anything fails, everything will be undone.

It is possible to upload multiple files. It is also possible to upload one single file to multiple resources at once.

### Example JSON

```javascript
[
  {
    file: "thumbsUp.1.png",
    attachment: {
      key: "19f50272-8438-4662-9386-5fc789420262",
      description: "this is MY file",
    },
    resource: {
      href: "/activityplans/activities/43a651b0-e4a6-4fed-8102-a6f67d82a78b",
    },
  },
  {
    file: "thumbsUp.2.png",
    attachment: {
      key: "11b9160c-ef51-4536-b97d-8e88bacf7568",
    },
    resource: {
      href: "/activityplans/activities/43a651b0-e4a6-4fed-8102-a6f67d82a78b",
    },
  },
  {
    resource: {
      href: "/activityplans/activities/43a651b0-e4a6-4fed-8102-a6f67d82a78b",
    },
    attachment: {
      key: "14f54569-645a-4916-894a-23187ecc179c",
      href: "https://www.google.be/?gws_rd=ssl",
    },
  },
  {
    file: "thumbsUp.1.png",
    attachment: {
      key: "449418b6-aa9a-4205-be52-b57636f8f042",
      description: "this is MY file",
    },
    resource: {
      href: "/activityplans/activities/2740a9d9-fe4a-413e-b5c8-46b8327ed61f",
    },
  },
  {
    file: "thumbsUp.2.png",
    attachment: {
      key: "79bce533-03bf-4a8c-b492-f84bf755ee84",
    },
    resource: {
      href: "/activityplans/activities/2740a9d9-fe4a-413e-b5c8-46b8327ed61f",
    },
  },
  {
    resource: {
      href: "/activityplans/activities/2740a9d9-fe4a-413e-b5c8-46b8327ed61f",
    },
    attachment: {
      key: "807333b2-97ec-4260-a9ad-c1615b30d923",
      href: "https://www.google.be/?gws_rd=ssl",
    },
  },
];
```

### Example curl

```bash
curl -X POST -F 'body=[
  {
    "file": "thumbsUp.1.png",
    "attachment": {
      "key": "19f50272-8438-4662-9386-5fc789420262",
      "description": "this is MY file"
    },
    "resource": {
      "href": "/activityplans/activities/43a651b0-e4a6-4fed-8102-a6f67d82a78b"
    }
  },
  {
    "file": "thumbsUp.2.png",
    "attachment": {
      "key": "11b9160c-ef51-4536-b97d-8e88bacf7568"
    },
    "resource": {
      "href": "/activityplans/activities/43a651b0-e4a6-4fed-8102-a6f67d82a78b"
    }
  },
  {
    "resource": {
      "href": "/activityplans/activities/43a651b0-e4a6-4fed-8102-a6f67d82a78b"
    },
    "attachment": {
      "key": "14f54569-645a-4916-894a-23187ecc179c",
      "href": "https://www.google.be/?gws_rd=ssl"
    }
  },
  {
    "file": "thumbsUp.1.png",
    "attachment": {
      "key": "449418b6-aa9a-4205-be52-b57636f8f042",
      "description": "this is MY file"
    },
    "resource": {
      "href": "/activityplans/activities/2740a9d9-fe4a-413e-b5c8-46b8327ed61f"
    }
  },
  {
    "file": "thumbsUp.2.png",
    "attachment": {
      "key": "79bce533-03bf-4a8c-b492-f84bf755ee84"
    },
    "resource": {
      "href": "/activityplans/activities/2740a9d9-fe4a-413e-b5c8-46b8327ed61f"
    }
  },
  {
    "resource": {
      "href": "/activityplans/activities/2740a9d9-fe4a-413e-b5c8-46b8327ed61f"
    },
    "attachment": {
      "key": "807333b2-97ec-4260-a9ad-c1615b30d923",
      "href": "https://www.google.be/?gws_rd=ssl"
    }
  }
]' -F "data=@thumbsUp.1.png" -F "data=@thumbsUp.2.png" http://yourserver.com/activities/attachments
```

## Requirements

This plugin is not standalone: it uses functionality of the sri4node instance (and optionally the security plugin) it is configured with. These are not declared as (peer) dependencies (sri4node is installed from git), so make sure your application uses at least:

- **sri4node >= v2.3.50**: needed for `errorToLogObject` and the generic error handling of streaming requests.
- **sri4node-security-api >= v2.3.13** (only when `security.plugin` is configured): needed for the `check` function.

Older versions are not supported: the plugin will fail at runtime.

## Configuration

- `s3key` : Use this key to connect to S3.
- `s3secret` : Use this secret to connect to S3.
- `s3bucket` : Store the attachments in this S3 bucket.
- `s3region` : Connect to this S3 region. Default `eu-west-1`.
- `maximumFilesizeInMB` : The maximum size for file uploads, in megabytes.

### Adding after handlers

You can add custom handlers in the routes that are handling your attachments :

```javascript
...
customroutes: [
  attachments.customRouteForUpload(uploadFile),  //uploadFile is a function that will be called ONCE FOR EACH FILE that has been uploaded on s3.
  attachments.customRouteForDownload(checkDownload, getCacheHeaders),
    //checkDownload is an optional function that is called to allow the client to check and abort the download, like in cases where it belongs to a deleted node
    //getCacheHeaders is an optional function to set cache headers
  attachments.customRouteForDelete(getFileName, deleteFile),  //getFileName is a function that is called to retreive the filename from the database. deleteFile is a function that will be called once the file is deleted on s3
  attachments.customRouteForGet(getAttJson) //getAttJson is a function that gets the JSON of an attachment resource.
]
...
```

You can use this to update for example a database table, or a JSONB column on the affected resource, etc..

### Security

This plugin works together with the sri4node-security-api plugin

```javascript
const attachments = sri4nodeAttachments.configure({
  s3key: process.env.S3_KEY,
  s3secret: process.env.S3_SECRET,
  s3bucket: process.env.S3_BUCKET,
  s3region: "eu-central-1",
  security: {
    plugin: securityPlugin,
    abilityPrepend: "",
    abilityAppend: "",
  },
});
```

you have to send the securityplugin into the configuration. the securityplugin has to be at least v2.3.13 as it needs the `check` function.

- `plugin`: the security plugin
- `abilityPrepend`: a string to prepend to the ability requested. upload will use ability `create`, download will use `read` and delete will use `delete`. if you want to have separate abilities for the attachments, like `attachment_create`,`attachment_read`,... set abilityPrepend to `attachment_`.
- `abilityAppend`: same as prepend, but append.

### Storing the attachment reference in your database

```javascript
const uploadFile = async function (tx, sriRequest, file) {
  await createOrUpdateAttachment(tx, sriRequest, file, false);
}

const deleteFile = async function (tx, sriRequest, resourceKey, attachmentKey) {
  await createOrUpdateAttachment(tx, sriRequest, { resource: { key: resourceKey }, attachment: { key: attachmentKey } }, true);
}

const getFileName = async function (tx, sriRequest, resourceKey, attachmentKey) {
  let resource = await tx.one('select * from "attachments" where resource = $1 and key = $2', [resourceKey, attachmentKey]);

  return resource.filename;
}

const getAttJson = async function (tx, sriRequest, resourceKey, attachmentKey) {
  let att = await tx.one('select * from "attachments" where resource = $1 and key = $2', [resourceKey, attachmentKey]);

  return makeAttJson(att, path + '/' + resourceKey);
}

///Example of createOrUpdateAttachment
...
async function createOrUpdateAttachment(tx, sriRequest, file, deleted) {
  let key = file.resource.key;
  let filename = file.file ? file.file.filename : null;
  //name, url, contenttype, description
  let contentType = null;
  if (file.file)
    contentType = file.contentType ? file.contentType : file.file.mimetype;

  let activity = await tx.oneOrNone('select key from activities where key=$1', [key]); //validates the parent exists NO.

  if (!activity) {
    throw new sriRequest.SriError({
      status: 409,
      errors: [{
        code: 'attachment.parent.missing',
        type: 'ERROR',
        message: 'The parent resource with key ' + key + ' does not exist.'
      }]
    })
  }

  let resource = await tx.oneOrNone('select * from "attachments" where resource = $1 and key = $2', [key, file.attachment.key]);

  if (resource) {
    if (resource.filename !== filename && !deleted) {
      throw new sriRequest.SriError({
        status: 409,
        errors: [{
          code: 'filename.mismatch',
          type: 'ERROR',
          message: 'The existing attachment (' + resource.filename + ') can only be replaced with a file with the same name. (not:' + filename + ' )'
        }]
      })
    }

    //update existing (including deleted flag)
    await tx.any('update "attachments" set "$$meta.modified" = current_timestamp, "$$meta.deleted" = $2, name=$3, url=$4, "contentType"=$5, description=$6 where key = $1', [resource.key, deleted, file.attachment.name, file.attachment.href, contentType, file.attachment.description]);
  } else if (!deleted) {
    //no resource yet.

    await tx.none('insert into "attachments" (key, resource, filename, name, url, "contentType", description) values($1,$2,$3,$4,$5,$6,$7)', [file.attachment.key, key, filename, file.attachment.name, file.attachment.href, contentType, file.attachment.description]);
  }
}
...

///example of attachments table

CREATE TABLE "attachments" (
    key uuid primary key,
    "filename" text,
  "resource" uuid REFERENCES "activities" (key) DEFERRABLE INITIALLY IMMEDIATE,
  "name" text,
  "description" text,
  "url" text,
  "contentType" text,

    "$$meta.deleted" boolean default false,
    "$$meta.modified" timestamp with time zone not null default current_timestamp,
    "$$meta.created" timestamp with time zone not null default current_timestamp
);

///example of adding $$attachments to your resource
...
afterRead: [addAttachments],
...

...
function makeAttJson(att, element) {
  let json = {};
  if (att.filename) {
    json.href = element.stored.$$meta.permalink + "/attachments/" + att.filename;
  } else {
    json.href = att.url;
  }
  json.key = att.key;

  json.contentType = att.contentType;
  json.description = att.description;

  return json;
}

async function addAttachments(tx, sriReq, elements) {
  for (let element of elements) {
    if (element.stored) {
      let attachments = await tx.any('select * from "attachments" where resource = $1 and "$$meta.deleted" = false', [element.stored.key]);
      element.stored.$$attachments = []
      attachments.forEach(atta => {
        element.stored.$$attachments.push(makeAttJson(atta, element))
      })
    }
  }
}
...
```

### Things to note

- Filenames have to be unique per resource. This means `/resource/guid/attachments/file1.jpg` can only contain one file1.jpg. It is possible to overwrite the file by sending file1.jpg to `/resource/guid/attachments/` but it must be accompanied by the same key. If not, an error is thrown.
- the `file` object passed to the callback function that runs for every uploaded file, is the JSON object that was sent for that file. `file.file` (that originally contained the filename) will be overwritten and contain the actual file itself (including filename, data, ...).
- the passed `file` will also contain a `mimetype`.
- `/resource/guid/attachments/` can be seen as a batch, as multiple attachments (BODY json array) and data files can be uploaded at once.
- the `routePostfix` for the download and delete are regexed to only fire on filenames. You are free to add extra routes like `/:key/attachments/:attachmentkey` if you want to handle showing a json file on that route for an attachment.
- you can throw errors in your afterUpload function. This will rollback all filechanges in the batch.
- uploads, copies and deletes of the same S3 files are serialized with PostgreSQL transaction-scoped advisory locks (`pg_advisory_xact_lock`), held until the transaction of the request ends. This way the rollback of a failing request can never delete or overwrite the files of a concurrent request, a file deleted by a concurrent request is never restored, and two concurrent requests can not both create a file with the same name (but another key), also across server instances (they share the database). A request writing a file that is being written by another request waits until that request is finished.
- the S3 changes of a request (promoted uploads and copies, deleted files) are made in the request handler, but the database transaction can still be rolled back after the handler: with `?dryRun=true`, when the client disconnects before the response is complete, or when another request in the same batch fails. Therefore the backups of overwritten and deleted files are only removed once the transaction is committed, and the S3 changes are undone (in reverse order) when it is rolled back. This needs `attachments.plugin` in `sriConfig.plugins` (create the attachment routes per sri4node configuration). It installs the sri4node `errorHandler` and `afterRequest` hooks that do this, and takes the outcome of the transaction from its pg-promise context. Without it the backups are removed right after the handler (an error is logged once), so S3 changes are not undone after such a rollback.
  The advisory locks of the transaction are released by its commit or rollback, before S3 is finalized. Therefore the plugin also locks the same files at session level on a connection of a small pool of its own (same database, application name `sri4node-attachments-fence`, as large as the sri4node pool), until the S3 changes are finalized: another request waits until they are committed or undone. Its own pool avoids borrowing a second connection from the sri4node pool while a request holds one.
  When the outcome of the transaction is unknown (e.g. a failing COMMIT), the files are left as they are and the backups are kept and logged. A delete that reported an error (e.g. a timeout) may still be executed by S3 later, so its backup is always kept and logged after a rollback.
  Every backup is logged (`console.info`, `[sri4node-attachments] backup of <file> created as <backup>, before <file> is changed`) as soon as it exists and before its file is overwritten or deleted, also without the plugin. The backup name does not contain the resource key, so after a crash this log line is the link between them.
  With `conditionalWrites` (default `true`) every write to an attachment file is a conditional S3 request (`If-Match` with the ETag of the expected state, or `If-None-Match: *` for a new file), so S3 itself refuses it (412) when the file was changed by someone else in the meantime:
  - the promotion of an upload or copy and the delete of an attachment: when S3 executes such a request late (it reported an error, e.g. a timeout), after the request was rolled back and another request already changed the file, the late request fails instead of overwriting or removing that newer content (unless that newer content is identical, same ETag).
  - the undo after a rollback: it can never overwrite or remove newer content, also not when the fence connection was lost (then the undo is still done) or between the check and the undo. A refused undo leaves the file as is, and keeps and logs the backup.
  - the undo of a promotion with an unknown outcome (e.g. a timeout) within the request: it is only undone when the file holds its result (the copy of a single-part object has the ETag of its source). When the file still holds its previous state there is nothing to undo; otherwise (e.g. a multipart upload, or someone else wrote it) it is left as is, and the backup is kept and logged.
  - when the HEAD of a file gives 403, a GET of its first byte gives its ETag (the ETag of a copy is not the one of the original, e.g. for a multipart object). Without the `s3:ListBucket` permission S3 answers 403 for a missing object (to a HEAD, a GET and the source of a copy alike), so a 403 on that GET is taken as absent: a new file is then only created with `If-None-Match: *`, so an existing file that the app can not read is never overwritten (the request fails). When the state stays unknown (another error), an existing file is never overwritten or deleted unconditionally: the request fails instead.
  - a file that HEAD and GET both answer with 403 is missing (without `s3:ListBucket`) or not readable: a new file is then only created with `If-None-Match: *` (without `conditionalWrites` the upload fails instead), and with the plugin installed a delete of the attachment succeeds but leaves such a file as is (logged as an error): it can not be backed up, so a rollback could not restore it. Most likely it is missing anyway; one that exists but is not readable must be removed by hand. Without the plugin it is deleted. Grant `s3:ListBucket` to tell a missing file apart.
  - a delete of an attachment whose file is already absent sends no delete at all, and a delete is refused (500 `delete.failed`) when the state of the file can not be established (a 403 on the HEAD and another error on the GET).
  - an older `@aws-sdk/client-s3` that does not know a condition member silently leaves it out of the request. Therefore every request is checked before it is sent: a request whose condition is missing fails (`the installed @aws-sdk/client-s3 does not send IfMatch ...`) instead of writing unconditionally. This module requires `@aws-sdk/client-s3` >= 3.1178.0 (the version it is tested with), so this only happens when the application forces an older version; upgrade it then (or disable `conditionalWrites`).
  This needs AWS S3 (conditional deletes since September 2025, conditional copies since October 2025) and the `s3:GetObject` permission (needed by a conditional delete). Disable it for an S3 compatible service that does not support these headers; the files are then only protected by the locks (see above). s3mock does not support them, the tests emulate them (`emulateConditionalWrites` in test/common.js).
  A request takes the fence locks of its files first and their transaction locks only once it holds all of their fences, so it never waits on a fence (released only when the other transaction is finalized, which PostgreSQL can not see) while holding a transaction lock. When the same file was changed more than once in a transaction, the undo of each change expects the state the undo of the later change restored (a restored copy can get another ETag, e.g. for a multipart object or with SSE-KMS). A request that writes the same file more than once is refused (409 `file.duplicate`).
  Known residual risks (accepted, by design):
  - a server process that stops (crash, kill) between the S3 changes and their finalization: PostgreSQL rolls back the transaction, but the S3 changes stay. The original is still in the bucket as the logged backup, and must be restored by hand.
  - a lost fence connection (database restart, network error) releases the session locks while the request still runs, so another request can change the same files. With `conditionalWrites` that is harmless for the undo (see above). Without it, a rollback then does not undo anything: the files are left as they are and the backups are kept and logged; the loss is noticed from the events of the connection and by a query just before the undo, a loss during the undo itself is not.
  - an S3 request with an unknown outcome that S3 executes late, after the rollback was undone, can still undo that restore (e.g. a late delete removes the restored file): its backup is always kept and logged. Without `conditionalWrites` it can also overwrite or remove newer content of a later request.
  - two batches with several sub-lists take their fence locks per sub-list, so not in one sorted order: they can deadlock. PostgreSQL detects that (the waits are between fence sessions) and fails one of them (500, rolled back).
  - a cycle through a fence and locks of the application (e.g. a row that `runAfterUpload` or an earlier request of the same batch locked, while the request holding the fence waits for that row) is not visible to PostgreSQL. Therefore the wait for a fence is bounded by `fenceLockTimeoutMs` (default 60000, a PostgreSQL `lock_timeout` on the fence connection only): the waiting request fails with 503 `file.busy` and is rolled back, so the other one can continue. A legitimate wait longer than that (another request still uploading the same file) fails the same way.
  - a `runAfterUpload` (or other handler code) that waits within the handler for another request on the same files, waits for a lock that the request itself holds.
- uploaded and copied files are first stored as temporary objects (`<uuid>-<filename>.tmp`), and an attachment that is overwritten is first backed up (`<uuid>-backup-<filename>.tmp`). These are removed when the request is committed or rolled back (the backups only after the database transaction has ended, see above). Some objects can be left behind on purpose, and are always logged as an error:
  - when the copy of a file to its real name fails with an unknown outcome (e.g. a timeout), S3 may still execute that copy after the rollback. The restored attachment can then be overwritten, so its backup is kept: the error log names both the attachment and its backup, so the original can be restored by hand. If the copy created a new attachment, that file is removed in the rollback, but S3 may create it again later without a database record (the log names it). Such a leftover file makes a later upload with the same filename and another key fail with `file.already.exists`, so remove it.
  - when a restore or a cleanup fails, the objects that could not be restored or deleted are logged and kept.

  A scheduled cleanup job can remove leftovers of crashed server processes, but must not identify temporary objects by the `.tmp` suffix alone: valid attachment filenames can also end in `.tmp`. Consult the application's attachment metadata to exclude live attachment keys, and retain logged recovery backups long enough for manual recovery before removing any old, confirmed temporary objects.

### TODO

- update the tests
