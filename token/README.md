# Keystub token (pump.fun, fees in SOL)

The coin is launched on **pump.fun** by our bot, so the bot is its creator and pump.fun pays it the **creator fee** in SOL.
pump.fun sets every trading fee itself (read on-chain, Dec 7 2026):

| Phase | Trader pays (pump.fun venue) | Creator fee (ours, SOL) |
|---|---|---|
| Bonding curve | 1.25% = 0.95% pump.fun + 0.30% creator | 0.30% |
| After graduation (PumpSwap canonical pool) | 1.25% down to 0.30%, by market cap | 0.95% down to 0.05%, by market cap |

Trades placed in pump.fun's own app also pay pump.fun its app fee on top; that never reaches us.

The keeper collects every creator fee and splits it (`SPLIT_TREASURY` / `SPLIT_HOLDERS` / `SPLIT_BURN`, default **75 / 0 / 25**):
**treasury 75%**, **buyback & burn 25%** (bot buys the token with SOL and burns it; supply really goes down), holders 0%.
Holder payouts (SOL straight to the top `HOLDER_LIMIT` wallets, by balance) still work if `SPLIT_HOLDERS` is set above 0.

## Wallets
- **bot** (`KEY_BOT`): coin creator, collects the creator fee, pays the treasury, buys back and burns, pays every network fee.
  When its own spare SOL drops below `BOT_MIN_SOL` it keeps part of the treasury share to refill.
- **TREASURY** (address only): receives the treasury share.
- No dev wallet and no dev buy.

## Run
```
npm install
cp .env.example .env                                   # fill it
npm run launch -- --name "Keystub" --symbol STUB       # dry run (simulated)
npm run launch -- --name "Keystub" --symbol STUB --send
npm run keeper:loop         # on the server, every 300 s
npm run feed                # on the server: public feed for the website (put HTTPS in front, set VITE_TOKEN_FEED)
npm run status
```
Payout and burn transactions carry the memos `keystub:treasury`, `keystub:burn` (and `keystub:holders`), so anyone can find
them on-chain. The keeper also writes every buyback, burn and holder payment (with its transaction) to
`data/<cluster>/feed/` (`index.json`, `days/<date>.json`, `w/<n>.json` per wallet); the website lists all of them from there.

## Notes
- pump.fun `create_v2` coins are **Token-2022**, 6 decimals. Built on `@pump-fun/pump-sdk` 4.3.1.
- The first fee collection opens two pump.fun accounts for the bot (its creator vault and its PumpSwap vault); their rent
  comes out of that first collection, so the first one can show ~0 or slightly below.

## Tests (Dec 7 2026)
- Devnet, test coin `94aEprLytnNvRCfpsohtXVsdn6LbBz6gBLq9MtaPaWDC` (create only, no dev buy): curve trades by 3 test
  wallets; keeper collected 0.000444 SOL (= 0.30% of 0.15 SOL volume), split 75/25, paid the treasury, bought back
  92,963.69 tokens on the curve and burned them (supply went down). A run stopped right after sending the fee claim
  (`KEEPER_CRASH_AT=claimsent`) was settled by the next run from the saved signature; nothing lost or doubled.
- Mainnet, simulated (Dec 7 2026): `create_v2`, a PumpSwap buy and a creator-fee collection (pool sweep + both vaults)
  on a live graduated coin all pass.
