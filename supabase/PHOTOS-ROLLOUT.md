# Private listing photo paths

The browser reserves a random `photos/<UUID>.<ext>` key before each upload. A private registry stores ownership separately from the key. In opaque mode, the public pages request short-lived URLs by published listing ID. The signer returns the listing ID and an opaque signed URL. It serves published photos to guests and leaves draft photo access to the existing owner-only editor flow.

The signer calls `oneoftwo_published_listing_photo_paths(uuid[])` with the server credential. The migration grants `service_role` only `EXECUTE` on this function and adds no listing column grants. The function accepts up to 50 IDs and returns only the listing ID and a canonical opaque path for published rows after cutover. `service_role` bypasses RLS, so granting it direct access to the listing ID, path and status would also let it read draft rows and any legacy owner-prefixed paths. Record existing effective listing grants in each target before deployment. Review broader grants separately if the target already has them. The lookup is unavailable to `anon` and `authenticated`.

These scripts leave the existing listing write gate in its current state. The cutover requires an explicit pause. Resuming listing writes or introducing a message write gate requires its own decision.

## Before any hosted change

1. Confirm the target project in its Dashboard. The first rehearsal belongs in OneOfTwo-Staging after approval. Confirm the expected listing IDs are UUIDs, the bucket is private and the current listing and Storage policies match `listings.sql`. Finish reviewing the catalog audit and effective grants. A prior `NULL` in a draft or photo access test means that case still needs a fixture and a result.
2. Use the existing listing write gate to pause writes in the approved project, after recording its value and obtaining approval for the pause. Verify the stored `writes_enabled` and the effective RPC are both `false`. Pause any separately authorized admin jobs that modify listings or Storage. Keep the freeze through the final compatibility and privacy checks.
3. Take and test a database backup that covers listings, related users, roles, grants, RPCs, constraints, policies and Storage metadata. Download the Storage objects separately using the Storage API. Keep the bytes, path, MIME type, size and SHA-256 in a restricted local directory. Record the deployed Git commit, configuration of the bucket, number of rows per status and the private list of object references. Verify that the database and the files can be recovered in isolation. A backup of Storage metadata alone cannot recover the bytes.

## Prepare, copy and switch

1. Run `photos-prepare.sql` under the authorized migration role. Verify `oneoftwo_listing_photo_read_mode()` returns `legacy`, the bucket is still private and the write gate is still closed. This phase adds the registry, the reservation RPC, the server-only lookup RPC, the attachment check and compatible Storage policies.
2. Deploy the `listing-photo-urls` Edge Function to the approved test project and serve the web build locally against that project. Set `ONEOFTWO_PHOTO_ORIGINS` to an exact allowlist including the test site's origin. Use the built-in server credential or a server-only `ONEOFTWO_PHOTO_STORAGE_KEY`. The function is public by design and authorizes each requested ID against the current published status. Deploy **this function only** with JWT verification disabled so that guests can request photos. Verify CORS and its empty response for legacy paths. Verify the compatible web build displays legacy photos and retains EN, PL and DE before proceeding. For a future hosted web deployment, allow the verified compatibility build and its scripts to propagate before cutover. Old tabs may need a reload after the columns are withdrawn.
3. Set the canonical target Project URL in `photos-plan.sql` and run it. Save the JSON array from `copy_manifest` to a private UTF-8 file outside the repository. The plan fingerprints all listing rows, reserves stable target keys and stops on unexpected owners, URLs or missing objects. Resolve any unclassified reference with the source bytes and approval before continuing. Preserve unreferenced originals separately.
4. Run the copy helper from a trusted operator shell. Confirm the same Project URL and project reference. Enter the server credential only in that shell's `ONEOFTWO_PHOTO_STORAGE_KEY` environment variable, for example with a password prompt. Clear it afterwards and keep it out of commands, shell transcripts and the repository.

   ```text
   node supabase/photos-copy.mjs https://<project-ref>.supabase.co <project-ref> <private-manifest.json>
   ```

   Save stdout as UTF-8 receipts only on exit code zero. The helper keeps the source, refuses overwrites and compares size, MIME and SHA-256. Rerun with the same manifest to recover from a partial copy. A conflicting target requires investigation before cutover.
5. Paste the JSON receipt array into the marked setting in `photos-cutover.sql`. Check the project, pause, backup, web build and signer again before running it. The transaction compares the receipt set and current Storage metadata, switches listing references, clears legacy URLs from listings, revokes direct browser access to the two photo columns and changes the read mode. It stops if a listing changed during the freeze or a browser role still has unexpected effective rights. The helper performs the byte comparison before the SQL step. Keep the source objects and the private mapping.
6. Repeat the checks below using fresh owner, second-account and guest sessions. Record SQL results, HTTP outcomes and hashes without including keys, user UUIDs, filenames or signed tokens in the report. Leave writes paused until an independent approval for any resumption.

## Acceptance tests in Staging

| Scenario | Expected result |
| --- | --- |
| Before and after | Same listing IDs, ownership, statuses and non-photo values. Every referenced photo has a verified copy and SHA-256. The bucket remains private and both write checks still show a pause. |
| Guest, published photo | Homepage, category and detail display the photo through a fresh signed URL. Its bytes match the backed-up file. An anonymous REST read of the two photo columns is denied. |
| Server photo lookup | The server credential resolves only requested published opaque photos after cutover. It gets an empty result in legacy mode, for draft or missing IDs and for batches over 50 IDs. `anon` and `authenticated` cannot execute the lookup. Compare the effective listing grants with the recorded baseline. |
| Guest or second account, draft | Cannot obtain metadata or a signature for somebody else's draft, including via a known listing ID, the Storage list/info API or direct Storage signing. The public signer also denies draft IDs for the owner. |
| Owner, draft | Can open the draft and preview its stored photo through the owner-only RPC and Storage authorization even without a direct column grant on `listings`. The guest and second account get no access to that draft or its photo. |
| Writes paused | All browser paths including direct reservation, upload, attachment and deletion stay closed. The app still allows the existing local preview. Test accepting a new upload, retry, replacement and rejection of attachment to a foreign file only in a disposable copy or a separately approved writable Staging trial. |
| Compatibility | Verify EN, PL and DE on home and editor, file names, local preview, existing listing content, and layout on mobile and desktop. A signer error keeps text listings visible. |
| Published legacy link | Verify public legacy URL denial without relying on the browser cache. Previously issued signed URLs may remain valid until expiry, and copies already saved elsewhere cannot be recalled by this migration. Test after the applicable link and cache lifetimes. |

Tests with no second account, no draft, or no attached draft photo must be recorded as untested. Add the missing data only in an approved non-production exercise. Never close an access test on the basis of a `NULL` or a metadata-only result.

For a disposable local restore with the Staging audit baseline, use `tests/photos-local-fixture.sql` to add a draft with photo metadata and record existing effective privileges. The fixture pauses writes in the local copy. Run `tests/photos-local-assert.sql` after prepare and after a rejected cutover with `-v opaque_mode=false`, then again after a successful cutover with its default mode. Both scripts require the local rehearsal marker `oneoftwo.pr9_local_rehearsal=on` and a Unix socket. Test Storage signing and SHA-256 separately over the isolated HTTP API with real photo bytes.

## Recovery

- **Before the switch commits.** On an error, allow the SQL transaction to roll back. Retain the original references, compatibility reader, private bucket and pause. Keep the manifest and copies to retry. Leave originals and incomplete copies in place until reviewed.
- **After the switch commits.** Keep the bucket private and writes paused. Keep the compatible reader and signer available. Repair delivery or restore verified bytes to the same opaque keys. If a replacement key is necessary, reserve a new opaque key, verify the copy and update the reference in a guarded transaction. Restoring the old public grants or serving an old owner-encoded URL would reopen the disclosure. A full recovery uses the verified backup in isolation first and requires a separate decision before a hosted restore.
- **Cleanup after acceptance.** Keep opaque objects after replacement so that a concurrent attachment cannot point at a deleted file. Review old objects, unused reservations and expired signed links in a separate authorized maintenance window with attachment writes paused. Recheck references immediately before authorized removal. Keep the originals and private manifest until the rollback window and the link/cache lifetimes have passed.
