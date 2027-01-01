# BloodPulse

Memecoin alert terminal built on Blood Client's live block feed. Every launch, dev move and whale trade, alerted from the block itself. No RPC provider, no indexer, no price API. Proof attached.

Built for the first Blood Client Hackathon (Jan 2 to 9, 2027).

## What it does

- Live slot feed plus `blockSubscribe` filtered by `mentionsAccountOrProgram` for the pump.fun program: each block's pump signatures arrive at the tip (feed lag 1 to 4 slots in local tests, Jan 1 2027), then resolve in parallel JSON-RPC batches of 50 via Blood `getTransaction` (maxSupportedTransactionVersion 1, so v1 txs are not dropped).
- Classification parses pump instruction discriminators including `buy_exact_quote_in_v3` and `sell_v3`, direct or embedded in aggregator router data. SOL size is labelled honestly: exact in, max, or min out. Same-wallet same-mint repeats in one block collapse into a bundle flag. Feed keeps launches, whales, dev moves and the largest buys/sells per block instead of raw spam.
- Watchlist wallets/mints poll `getSignaturesForAddress` every 8s (low volume).
- Coin list (original BloodPulse layout, inspired by familiar trading terminals): image, name, ticker, age, market cap and % since first seen this session, plus session volume, buy/sell txns, makers, holders, net SOL flow and a market-cap sparkline. Tabs: Pulse, Fresh launches, Movers, Whales, Dev watch, Watchlist. Name, ticker and metadata URI come from the mint's Token-2022 tokenMetadata extension read through Blood `getMultipleAccounts` (prioritised by Pulse ranking on every tab), the Metaplex metadata PDA for legacy SPL mints, and launch-instruction parsing for fresh coins; a coin only appears once its real name and ticker are known, never as a mint-address placeholder, and only once its market cap is above $5,000: every tab applies the $5k quality gate, fresh launches stay hidden until they cross it, and coins that fall back below it disappear again. Market cap is derived from the pump bonding-curve account reserves read through Blood (virtual SOL/token reserves times supply), with trade-price and launch-seed fallbacks so fresh rows show a value immediately; the pill shows % since first seen this session or bonding-curve progress. SOL/USD comes from Raydium SOL/USDC pool vault reserves read through Blood, no price API. Holders and creator come from Blood `getAsset`. Coin images load from the coin's own metadata URI, are cached server-side and served from `/api/img/<mint>` so slow IPFS pfps still display; every row falls back to a generated avatar until the real pfp lands, never a placeholder question mark. Session stats derive only from classified Blood-feed trades.
- Tap any coin: holder concentration (`/state/holders/<mint>`), funding ancestry (`blood_getFundingAncestry`, bundle/cluster evidence), terminal spoofs (`blood_getTerminalSpoofs`, masked-bot flags), and proof (`blood_getProof`).
- Read-only wallet connect (Phantom/Solflare and any Solana Wallet Standard wallet, legacy injected providers as fallback, mobile open-in-wallet links when no wallet is injected): the app only asks who you are, never requests a signature or transaction, and disconnects cleanly. Silent reconnect on return if the wallet still trusts the site. The watchlist is saved per wallet address in the browser (guest list migrates on first connect, your own wallet is seeded once), and only public watched addresses are sent to the server so it can poll their trades. Alerts only: no trading, no custody, no signing.

## Why no RPC matters

Every number on screen comes from Blood Client's own node reading Solana blocks directly, or is labelled as our own rule. No Helius, no Birdeye, no Dexscreener, no API key. Alerts carry a proof you can check instead of trusting our backend.

## Run it

Node 20+ (uses native WebSocket and fetch). No dependencies.

```bash
node server.mjs
# open http://localhost:8787 (landing page) or http://localhost:8787/app (live terminal)
```

## Honest limits (verified live, Jan 1 2027)

- Spike results Jan 1 2027: `programSubscribe`, `accountSubscribe` and `logsSubscribe` with mentions were silent; all-logs is a sampled subset containing no pump txs; `blockSubscribe` full details are ignored (signatures only) but the mentions filter works and is the core feed. Signature polling lagged the tip by roughly 120 to 720 slots and is now only used for watchlist.
- Aggregator-routed trades hide inner instructions (`meta` innerInstructions/logs/balances are null or empty), so roughly a quarter of scanned pump txs classify; the rest are filtered out rather than guessed. Trade size is parsed from instruction data, not balance diffs.
- Processing caps at 160 signatures per block and drops stale blocks under load (skipped count in health), so launch capture is best-effort, not complete.
- Processed is never shown as confirmed. Unknown is shown as unknown.
- Blood Client is young and unaudited. BloodPulse only reads data and never custodies funds, so exposure is uptime, not money. No token promotion.

## AI disclosure

Built with AI assistance (Muse) for research, code and docs, directed and tested by Cipher. Alert rules are transparent code in `server.mjs`, no AI scoring.

## License

MIT
