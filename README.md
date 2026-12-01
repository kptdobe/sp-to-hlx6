# sp-to-hlx6

Migrates the **preview** partition of a helix content bus (SharePoint / Google Drive projects) to an hlx6 source bus site.

Adapted from `da-hlx6-migration` (auth, storage, scope and ULID helpers).

## Flow

1. **download**: lists and downloads `s3://helix-content-bus/<cbid>/preview/` into `data/<cbid>/files/`, with headers and metadata in `data/<cbid>/manifest.json`. Reruns skip objects whose ETag is unchanged.
2. **convert**: writes `data/<cbid>/converted/`, `plan.json` and `convert-report.json` for inspection.
   - `.md` files become hlx6 source HTML (`<body><header></header><main>…</main><footer></footer></body>`). The converter runs the helix-html-pipeline steps up to block creation, so tables become `div.block` structures and `metadata` / `section-metadata` stay as blocks.
   - `.json` files are kept 1:1.
   - Other hlx6-supported types (`pdf`, `svg`, `png`, `mp4`, …) are copied 1:1.
   - `/.snapshots/**` (snapshot manifests and resources) is copied as-is, without conversion, to the **target content bus** (`helix-content-bus/<target cbid>/preview/.snapshots/`), because hlx6 reads snapshots from there. Images referenced by snapshot pages are copied too.
   - The report lists excluded files (`/.helix/*`, `/helix-env.json`, unsupported extensions, path collisions), conversion errors, referenced `./media_*` images and external images.
3. **upload**: writes `plan.json` objects to `s3://helix-source-bus/<org>/<site>/` with hlx6 metadata (`doc-id`, `last-modified-by`, `uncompressed-length`, `doc-last-modified`, and provenance fields). It also adds `.props` folder markers. HTML and JSON are gzip-encoded; binaries are not.
   - Upload is a dry-run unless you pass `-x`. It refuses to write into a nonempty target without `--overwrite`, and it keeps existing `doc-id`s when overwriting.
   - Referenced `media_*` images missing from the target are copied inside the media bucket with a server-side `CopyObject` (metadata kept), from `helix-media-bus/<source cbid>/<hash>` to `helix-media-bus/<target cbid>/<hash>`. There is no size limit. Names are content hashes, so references stay valid.

## Target site

- **Exists as an hlx6 site** (`content.source` is `https://api.aem.live/<org>/sites/<site>/source`): the script uploads to it.
- **Exists but is not hlx6** (for example, the original SharePoint/OneDrive site): the script refuses.
- **Missing**: `--source-site <org/site>` (the original site) is required, and its content bus ID must match `<cbid>`.
  - A dry-run reports the site it would create and the predicted content bus ID (`sha256(source url)`, truncated to 59 characters).
  - With `-x`, the script asks for confirmation (`-y` skips the prompt). It then creates the site with `PUT https://api.aem.live/<org>/sites/<site>/config.json`, copying the `code` from the original site and setting the content source to the source bus.
  - The API token comes from `DA_CONFIG_TOKEN`, or else from the `da-auth` CLI (`DA_AUTH_CLI` overrides its path).

## Safety

The source content bus ID is **never written**: the scope refuses a target with the same content bus ID, and any write under `<source cbid>/` in any bucket. Writes are only allowed to:

- `helix-source-bus/<org>/<site>/`, using the scoped migration role;
- `helix-media-bus/<target cbid>/` and `helix-content-bus/<target cbid>/preview/.snapshots/`, using operator credentials.

When the target site does not exist yet, the script checks, before creating it, that its future content bus ID is different from the source ID and **unused**: nothing in `helix-content-bus/<target cbid>/` or `helix-media-bus/<target cbid>/`, and nothing in `helix-source-bus/<org>/<site>/`. It also stops before any write if the created site ends up with a different content bus ID. Reruns against an existing site need `--overwrite` to overwrite documents or snapshots.

## Auth

The same model as `da-hlx6-migration` applies:

- **Reads** (content bus, config bus, target listing, media bus) use operator AWS credentials. They come from the KLAM browser login (`aws login`, profile `da-hlx6-migration-login`) or the default credential chain.
- **Writes** use the shared `da-hlx6-migration` role, assumed with session tags limited to the target site (`--role-arn` / `MIGRATION_ROLE_ARN` to override).
- An optional `.dev.vars` file (`-e`) can set `AWS_PROFILE`, `MIGRATION_ROLE_ARN`, and similar values.

## Batch preparation

`node bin/prepare.js [-i data/sites.json] [-o data/migration.json] [-t pfizer-aem]` (read-only) reads a list of site configs (`{ "sites": [{ "path": "/config/<org>/sites/<name>.json", "name": "<name>" }] }`). For each site it writes into `migration.json`:

- `source`: org, site, content bus ID, content source and code. When other listed sites use the same content bus, they are listed in `sharedContentBusWith`, and the site is `ignored` (not migrated). To migrate one of them anyway, set its `status` to `ready` in `migration.json`. Regenerating keeps that choice (`"included": "manual"`).
- `destination`: `<target-org>/<name>`, whether it exists, and its existing or predicted content bus ID. For new sites it also lists any already-used locations (`used`).
- `status`: `ready` (new destination, unused content bus ID), `exists` (destination is already an hlx6 site, so a rerun needs `--overwrite`), `ignored` (shares its content bus ID with other listed sites), `blocked` (with `issues`) or `error`.

## Usage

```bash
npm install
node bin/sp-to-hlx6.js download <cbid>
node bin/sp-to-hlx6.js convert <cbid>
node bin/sp-to-hlx6.js upload <cbid> <org>/<site>        # dry-run
node bin/sp-to-hlx6.js upload <cbid> <org>/<site> -x     # write
node bin/sp-to-hlx6.js upload <cbid> <org>/<new-site> --source-site <org>/<original-site> -x  # create site, then write
node bin/sp-to-hlx6.js run <cbid> <org>/<site> [-x]      # all steps
```

Playground: `f14feeee9b5948521e239e2baf581c62658d8999a0fba44f3316d987683` (original site `kptdobe/allow-timing-media`), migrated to `kptdobe/allow-timing-media-hlx6`.

## Known gaps (to review after the first downloads)

- Rerunning `upload -x --overwrite` is idempotent: existing `doc-id`s are kept, and only missing media are copied.
- Sheets are copied in the content-bus `multi-sheet` JSON format. The hlx6 sheet format still needs to be compared.
- Legacy `.helix/*` config is not migrated. Use the config service instead.
