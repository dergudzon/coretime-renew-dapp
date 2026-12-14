# Robonomics Coretime Renewal

Minimal dapp for renewing Polkadot coretime for Robonomics (ParaId 3388) on the Polkadot Coretime chain.

- shows the sale state without a wallet: current region, potential renewal (core, price), interlude end and renewal deadline;
- connects to the Polkadot.js extension (Talisman / SubWallet work too), any account can pay;
- if the payer lacks DOT on the Coretime chain, teleports the missing amount from Asset Hub
  (`polkadotXcm.limitedTeleportAssets`, checked with `dryRunApi` before signing) and waits for the deposit;
- sends `broker.renew(core)`, with the core taken from `broker.potentialRenewals` and re-read right before signing,
  and checks for the `broker.Renewed` event;
- links to the same call in Polkadot.js Apps as a fallback.

## Run

```sh
npm install
npm run dev       # http://localhost:5173
npm run build     # static files in dist/
```

RPC endpoints (comma-separated lists) can be overridden through `.env`:

```sh
VITE_CORETIME_RPC=wss://...,wss://...
VITE_ASSET_HUB_RPC=wss://...
```

## How the sale works

- A region lasts 5040 timeslices (28 days); a timeslice is 80 relay blocks.
- Renewal is possible only after the sale rotates, when `PotentialRenewals[{core, when}]` has `when == saleInfo.regionBegin`.
- After rotation, the interlude (7 days) allows renewals only; then the leadin starts and cores may sell out. Renew during the interlude.
- The price grows by 3% per renewal. The core index may change after a renewal.

## License

MIT, see [LICENSE](LICENSE).
