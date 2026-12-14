# Song catalog rollout

The public `GET /song` response keeps the existing music-page fields: `_id`,
`title`, `artist`, `composer`, `category`, `album`, `year`, `url`, `image`, and
`orderBy`. Only these fields are serialized. Unknown/new database fields remain
private. Queries cannot filter by private rights fields or Mongo operators.
`GET /song/:id` and all writes retain their existing login requirement.

Private catalog fields are `writers`, `bmiWorkNumber`, `iswc`,
`copyrightRegistration`, `recordings` (ISRC, release, artist, URL, year) and the
credit, ownership and release evidence below. They remain optional for every category until verified from the relevant
rights source. An original can be catalogued before its splits/registrations are
known; a cover or mission song does not acquire an invented registration or
ownership claim. Neither the display `composer` nor a recording's performer is
converted into a verified writer.

The legacy display fields are retained during the frontend rollout. Songs may
now omit a URL and have an empty recordings list. Existing playback URLs are
copied into recording entries, alongside their existing performer/release/year;
the original fields stay intact. Already populated recordings are untouched.
The existing seed payloads still validate and need no data changes.

## Credit, ownership and release evidence

These are separate records, and nothing is copied from one to another. A person
with several roles gets an entry in each list.

| Question | Song | Recording |
|---|---|---|
| Who created it? | `writers[].contribution`: `music`, `lyrics` or `both` | `performers` (name, roles), `midiProgrammers` (name, part), `sourceSession` |
| Who owns or is owed what? | `writers[].share`, `splitSheets` | `performerAgreements` |
| What supports a release? | `licenseEvidence`, `generativeAi` | `licenseEvidence`, `technicalProcessing`, `generativeAi` |

- **Missing is not "none".** An empty list or absent field means nobody has
  recorded it. Leave an unresolved share out.
- **Agreements are links.** `splitSheets` and `performerAgreements` hold a version,
  the private location of the signed document and its effective date. The terms stay
  in the document. List only agreed versions, and keep the earlier ones.
- **Technical processing** is mixing, pitch correction or mastering, including by an
  AI tool. Generated material goes in `generativeAi`.
- **`generativeAi.status`** is `none` or `used`, and is left out until someone has
  checked. `used` needs at least one entry in `uses`: the tool, the passage, whether it
  contributed to the `composition`, `sound` or `both`, whether it reached the submitted
  version, and a `pending`, `eligible` or `ineligible` decision for each service.
- **Each live take** kept for review is its own recording, labeled with `take`. Its
  `livePerformance` links the gig (`gigId`) and holds the date, the venue and the
  original `sourceFiles`. Each file has the `start` and `end` of the song as `HH:MM:SS`
  from the beginning of that file. If the recorder split the song across two files, add
  both. Keep the date and venue here even when there is a gig, because a gig can be deleted.

Every recording has an `_id` that agreements can refer to before it has an ISRC.
`PUT /song/:id` replaces any list it is sent, so read the song first and send back
every entry, with its `_id`. Edits are checked by the same rules as new songs.

## Repeat imports

The loader adds facts that are missing and keeps recording ids, credits, agreements,
evidence and existing writers. It matches a recording by ISRC, then URL, then release
and artist. If the release and artist fit more than one recording, it stops before
writing. Add the ISRC or URL to the right recording and run it again.

## Migration proof on a local copy

Build the script with `npm exec tsc -- -p tsconfig.prod.json`. Restore a database
copy into a local MongoDB instance, with a database name containing a separate
`copy`, `dev`, or `test` component. Set `MONGO_DB_URI` privately to that local
copy. Never point this verification at production.

```sh
npm run migrate:song-catalog
npm run migrate:song-catalog -- --apply
npm run migrate:song-catalog -- --apply
```

The first invocation reports `DRY RUN` and changes no records/indexes. Apply
initializes only missing recordings, preserving rights and all legacy fields.
It creates the sparse unique URL index before dropping the old non-sparse
constraint, so multiple songs without a URL are supported while duplicate URLs
are still refused. The second apply reports zero songs and zero index changes.
An existing recordings list, including an empty list, is never overwritten.

Song's automatic index creation is disabled: this transition is explicit,
never triggered by application startup. The replacement index must be in place
before loading multiple unrecorded songs. This issue verifies the migration on
a disposable copy; any actual deployment/data migration remains a separately
authorized operation. Coordinate the catalog release with the music-page
consumer, JaMmusic's catalog/PDF work, while retaining legacy fields until that
consumer is deployed. No production migration or catalog loading runs here.
