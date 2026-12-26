# Rootprint — Know the root cause before you file

Rootprint is a personal audit agent that lives on a Fly.io Sprite. Paste a
bug-bounty finding before you file it; Rootprint checks it against governed
audit memory in Pinecone (through the Sprites connector gateway — **zero API
keys on the Sprite**) and returns **FILE / DO NOT FILE / WATCH** from a
deterministic duplicate gate, then records the decision in an append-only
SHA-256 hash-chain ledger.

- Live demo: https://rootprint-calsd.sprites.app
- Built for Fly.io Hack-mas 2026 (26 Dec 2026 – 1 Jan 2027).
- Node.js standard library only, zero npm dependencies.

## How it works

1. **Capture** — paste a finding (title + root cause).
2. **Check** — the Sprite queries Pinecone (`llama-text-embed-v2` integrated
   embeddings) in two namespaces: `__default__` (12 fictional SAMPLE
   findings) and `user_logged` (findings you logged as FILE). The gate scans
   **all** top matches: similarity ≥ 0.60 against a `published`/`known-issue`
   record → **DO NOT FILE**; ≥ 0.60 against your own `filed` record →
   **WATCH** (already logged); ≥ 0.40 → **WATCH**; otherwise **FILE**.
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
- Runtime key check inspects process environment variable names matching
  secret/provider patterns (no Pinecone key in Sprite env), not the entire
  host filesystem or platform-injected tokens. `RP_GW_URL` holds an internal
  `sprite.internal` gateway URL (not an API key), so it is intentionally not
  counted by the key check.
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

## Verify the proof bundle

Export `rootprint-proof-bundle.json` from the Report tab (rows are
newest-first; the verifier reverses them), then:

```js
const fs = require("fs"), crypto = require("crypto");
const b = JSON.parse(fs.readFileSync("rootprint-proof-bundle.json", "utf8"));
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

Note: hashing uses Node `JSON.stringify` byte semantics (row key order as
exported, no spaces, raw UTF-8); default Python `json.dumps` will not
reproduce it. Do not reorder keys before hashing.

## Self-host

Requires a Fly.io Sprite with a Pinecone connector named with prefix
`rootprint`. Set the connector gateway URL in the Sprite service env as
`RP_GW_URL` (never commit the real connector ID to source/repo), e.g.
`fly sprites services register -s <sprite> http --port 8080 --cwd /home/sprite/rootprint-app -e RP_GW_URL=<gateway-url> -- node server.js`
(`-e/--env KEY=value` verified against `flyctl sprites services register --help`). Then:

```sh
node server.js        # listens on :8080
node test.js          # regression tests, no network needed
```

Create the Pinecone index `rootprint-mem` manually first (integrated
`llama-text-embed-v2`, serverless); only the 12 sample findings seed
automatically on first check — seed does not create the index.
