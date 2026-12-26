# Rootprint — Know the root cause before you file

Rootprint is a personal audit agent that lives on a Fly.io Sprite. Paste a
bug-bounty finding before you file it; Rootprint checks it against governed
audit memory in Pinecone (through the Sprites connector gateway — **zero API
keys on the Sprite**) and returns **FILE / DO NOT FILE / WATCH** from a
deterministic duplicate gate, then records the decision in an append-only
SHA-256 hash-chain ledger.

- Live demo: https://rootprint-calsd.sprites.app
- Code: https://github.com/Rush69/rootprint
- Demo video (58s): attached to the Hack-mas demo post on X tagging
  [@flydotio](https://x.com/flydotio) — no separate video URL yet; this line
  will be replaced with the post link once published.
- Proof bundle: [`rootprint-proof-bundle.json`](rootprint-proof-bundle.json)
  is committed in this repo (13 ledger rows exported from the live demo,
  newest-first) so the hash chain can be verified without the live site —
  see "Verify the proof bundle" below. Terminal evidence recordings are
  also in-repo: `terminal-env.cast` (0-keys env check) and
  `terminal-verify.cast` (verifier run), both asciinema casts of real
  sessions.
- Built for Fly.io Hack-mas 2026 (26 Dec 2026 – 1 Jan 2027).
- Node.js ≥ 18 standard library only, zero npm dependencies.

## How it works

1. **Capture** — paste a finding (title + root cause).
2. **Check** — first, an exact-match guard hashes the normalized finding
   text (NFKC, lowercase, punctuation/whitespace collapsed) and compares it
   with `findingHash` on logged FILE rows in the ledger; an exact repeat
   returns **WATCH** at similarity 1.00 immediately (Pinecone upserts are
   eventually consistent, ~1 min, so this also covers the indexing lag —
   note that 1.00 is a ledger exact match, not a Pinecone vector score).
   Otherwise the Sprite queries Pinecone (`llama-text-embed-v2` integrated
   embeddings, top-3 per namespace) in two namespaces: `__default__` (12
   fictional SAMPLE findings) and `user_logged` (findings you logged as
   FILE). The gate scans **all** returned matches: similarity ≥ 0.60 against
   a `published`/`known-issue` record → **DO NOT FILE**; ≥ 0.60 against
   your own `filed` record → **WATCH** (already logged); top match ≥ 0.40 →
   **WATCH**; otherwise **FILE**. Non-finite scores fail closed (502), never
   FILE. Input text is capped at 4,000 characters.
3. **Log** — the decision is appended to the hash-chain ledger. FILE /
   FILE (OVERRIDE) decisions also upsert the finding into the `user_logged`
   Pinecone namespace with status `filed` (never `published`/`known-issue`),
   capped at 25 records, so re-checking the same root cause returns WATCH:
   Rootprint remembers (up to the 25-record demo cap).
4. **Report** — real ledger counts, modeled hours saved, runtime key check,
   and a downloadable proof bundle (JSON).

## Security posture

- No API keys in code or Sprite env; Pinecone is reached only through the
  Sprites gateway (`sprite.internal`, unreachable from the internet).
- `/api/log` requires a server-issued, single-use `checkId` from a real
  `/api/check`; similarity/topMatch are server-owned, decisions allowlisted
  and bound to the check verdict (mismatch → 400, checkId not consumed).
- 16 KB body cap, JSON content-type required, Origin check, per-IP rate
  limit (10 checks/min/IP), global concurrency (4) + daily caps (300 checks,
  5 overrides; both refunded on gateway/append failure), security headers
  (CSP, nosniff, frame deny), static path traversal guards, ledger fails
  closed on corruption (never silently resets), fsync on append.

## Honest disclosures

- Hosted demo runs on Fly.io free welcome credit (expires 2 Jan 2027, no
  card on file) and Pinecone free tier; if suspended during judging, see the
  recorded demo, sample proof bundle JSON, and zero-dependency self-host
  instructions below.
- Public demo is intentionally unauthenticated for frictionless judging.
  Protections are limited to per-IP/daily rate caps, server-issued checkId
  binding for logs, and strict input caps; real personal use should sit
  behind Fly/Tailscale private access.
- The SHA-256 hash chain detects accidental corruption or single-row edits
  via the exported JSON, but is not externally anchored or signed; a Sprite
  root owner could rewrite history and recompute all hashes.
- Runtime key check (`keysOnSprite()` in `server.js`, surfaced in
  `/api/health` and every check response) counts process environment
  variable **names** matching exactly
  `/PINECONE|NEBIUS|API[_-]?KEY|SECRET|TOKEN|PRIVATE[_-]?KEY|^AWS_/i`.
  It does not inspect the host filesystem or platform-injected tokens.
  `RP_GW_URL` holds an internal `sprite.internal` gateway URL (not an API
  key) and does not match that regex, so it is intentionally not counted.
  Reproduce the demo's 0-keys check yourself (names only, values never
  printed):

  ```sh
  fly sprites exec -s rootprint -- sh -c \
    'env | cut -d= -f1 | grep -ciE "PINECONE|NEBIUS|API[_-]?KEY|SECRET|TOKEN|PRIVATE[_-]?KEY|^AWS_"'
  # expected output: 0
  ```

  The recorded session is `terminal-env.cast` in this repo.
- Duplicate gating uses deterministic cosine thresholds calibrated to
  llama-text-embed-v2 on 12 fictional sample records, with no LLM reranking;
  heavy paraphrasing or keyword stuffing can shift scores across thresholds.
  This is a deterministic gate, not LLM reasoning or self-learning.
- The Pinecone connector URL points to Fly's internal sprite.internal
  gateway (unreachable outside the Sprite) and ledger writes assume a single
  Node.js process.
- User memory: only FILE decisions enter the `user_logged` namespace, always
  with status `filed`, capped at 25 records, bound to a single-use checkId
  whose verdict must match the logged decision (FILE (OVERRIDE) only from a
  DO NOT FILE/WATCH verdict, max 5 overrides/day, so overrides can consume
  part of the 25-record quota).
  Sample corpus stays read-only fictional data; never paste unpublished real
  findings into the public demo.
- Rate limits, daily counters, override quota, and pending `checkId`s are
  in-memory state in a single Node.js process: they reset on restart, and
  the design does not scale to multiple replicas without shared state.
  The ledger file (`ledger.jsonl`, runtime state, not committed) is the
  only durable store besides Pinecone.
- "Hours saved" in the Report tab is a MODELED estimate (labelled as such
  in the UI), not measured data; ledger counts and verdicts are REAL.
- This is a scoped Hack-mas MVP, verified end-to-end on a phone — not a
  production service. No auth, no multi-user isolation, no external
  anchoring of the ledger (see above).

## Verify the proof bundle

Use the committed [`rootprint-proof-bundle.json`](rootprint-proof-bundle.json)
in this repo, or export a fresh one from the Report tab (rows are
newest-first; the verifier reverses them). Save this snippet as `verify.js`:

```js
const fs = require("fs"), crypto = require("crypto");
const file = process.argv[2] || "rootprint-proof-bundle.json";
const b = JSON.parse(fs.readFileSync(file, "utf8"));
if (!Array.isArray(b.ledger_append_only) || b.ledger_append_only.length === 0) {
  console.error("FAILED: bundle has no ledger rows");
  process.exit(1);
}
const rows = [...b.ledger_append_only].reverse();
let prev = "GENESIS", ok = true;
for (const r of rows) {
  // Hash the whole row except `hash` itself, in file key order. This covers
  // newer fields (e.g. `findingHash` on FILE rows since v9) automatically;
  // a fixed field list would fail those rows.
  const {hash, ...body} = r;
  const h = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const chainOk = r.prev_hash === prev, hashOk = h === r.hash;
  console.log(r.id, {chainOk, hashOk});
  if (!chainOk || !hashOk) ok = false;
  prev = r.hash;
}
console.log(ok ? "VERIFIED" : "FAILED", rows.length, "rows");
process.exit(ok ? 0 : 1);
```

Run it against the in-repo bundle (or pass any exported bundle path):

```sh
node verify.js rootprint-proof-bundle.json
# LG-0001 { chainOk: true, hashOk: true }
# ... one line per row ...
# VERIFIED 13 rows        (exit code 0; FAILED / empty bundle -> exit 1)
```

Note: hashing uses Node `JSON.stringify` byte semantics (row key order as
exported, no spaces, raw UTF-8); default Python `json.dumps` will not
reproduce it. Do not reorder keys before hashing. The recorded verifier
session is `terminal-verify.cast` in this repo.

## Self-host

Requirements: **Node.js ≥ 18** (uses global `fetch`, `AbortSignal.timeout`,
`crypto.randomUUID`; zero npm dependencies, nothing to install) and a
Fly.io Sprite with a Pinecone connector named with prefix `rootprint`.

Pinecone index (create manually first — the app seeds records but does
**not** create the index):

| Setting | Value |
|---|---|
| Index name | `rootprint-mem` |
| Type | Serverless (demo: aws / us-east-1, free tier) |
| Embedding | Integrated `llama-text-embed-v2`, field map: `text` |
| Namespaces | `__default__` (12 fictional SAMPLE findings, seeded on first check), `user_logged` (your FILE decisions, cap 25) |
| Record fields | `_id`, `text` (embedded), `title`, `root_cause`, `severity`, `program_type`, `status` (`known-issue`/`published`/`filed`/`watch`), `date`, `sample` (`"true"`/`"false"`) |

Set the connector gateway URL in the Sprite service env as `RP_GW_URL`
(never commit the real connector ID to source/repo), e.g.
`fly sprites services register -s <sprite> http --port 8080 --cwd /home/sprite/rootprint-app -e RP_GW_URL=<gateway-url> -- node server.js`
(`-e/--env KEY=value` verified against `flyctl sprites services register --help`). Then:

```sh
node server.js        # listens on :8080
node test.js          # regression tests, no network needed
```
