# Session 7J-B invSys

Starting commit: `2ecea8de62004780d80b7b2cc7a76a0f8c843377`.

The authenticated **invSys** navigation item opens the project-filtered Files view. Choose invSys when uploading or use the owner-only association form on a managed file?s details page. Choose General files to remove the association. General Files still shows all files the current account can access. Downloads use the ordinary authorized endpoint. No directory or alternate download URL is exposed.

A versioned optional project field lives in the managed file document. Existing records without the field are unchanged. Only explicit metadata changes change an existing revision. The association never changes ACLs, object identity, hashes or accounting. The existing audit outbox records owner-initiated association changes. Recovery retains the CouchDB field together with the matching object. A downgrade would lose awareness of project association even when the older version understands the file ACL. Follow the stricter upload and lifecycle downgrade restrictions for a deployment containing these stages.

RED: the HTTP test expected an authenticated-page login redirect and got no redirect before the route existed. The HTTP and real-service tests cover private denial, explicit selected sharing, removing an association, stable object identity and a restart.
