# BloodPulse

Memecoin alert terminal built on Blood Client's live block feed. Every launch, dev move and whale trade, alerted from the block itself. No RPC provider, no indexer, no price API. Proof attached.

Built for the first Blood Client Hackathon (Jan 2 to 9, 2027).

## What it does

- Live slot and block feed over Blood WebSocket (`slotSubscribe`, `blockSubscribe`), with feed health always visible. A dead feed looks dead.
- Polls Blood RPC `getSignaturesForAddress` for the pump.fun program and your watchlist wallets/mints, then parses each transaction's pump instruction data (launch name/symbol, buy/sell SOL size) from Blood `getTransaction`.
- Alert cards: type, mint, wallet, SOL size, slot, slot lag vs tip, confirmation status, flags (dev-move, whale at your threshold, watchlist).
- Click any alert: holder concentration (`/state/holders/<mint>`), funding ancestry (`blood_getFundingAncestry`, bundle/cluster evidence), terminal spoofs (`blood_getTerminalSpoofs`, masked-bot flags), and proof (`blood_getProof`).
- Watchlist and whale threshold, no account, no wallet connect. Alerts only: no trading, no custody, no signing.

## Why no RPC matters

Every number on screen comes from Blood Client's own node reading Solana blocks directly, or is labelled as our own rule. No Helius, no Birdeye, no Dexscreener, no API key. Alerts carry a proof you can check instead of trusting our backend.

## Run it

Node 20+ (uses native WebSocket and fetch). No dependencies.

```bash
node server.mjs
# open http://localhost:8787
```

## Honest limits (verified live, Jan 1 2027)

- `logsSubscribe` with mentions returned nothing in spike tests, and confirmed all-logs arrived lagged with empty logs (`logsUnknown`). So the core is the live block/slot WebSocket plus signature polling, and every card shows its slot lag instead of pretending to be instant.
- `getTransaction` meta balances were empty in spike samples, so trade size is parsed from instruction data, not balance diffs.
- Processed is never shown as confirmed. Unknown is shown as unknown.
- Blood Client is young and unaudited. BloodPulse only reads data and never custodies funds, so exposure is uptime, not money. No token promotion.

## AI disclosure

Built with AI assistance (Muse) for research, code and docs, directed and tested by Cipher. Alert rules are transparent code in `server.mjs`, no AI scoring.

## License

MIT
