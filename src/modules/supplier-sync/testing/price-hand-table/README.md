# Price hand table

Expected sale prices for the specs of phase 3 (sale prices and the REPRICE
run; `plans/namez-business/PHASE3-DESIGN.md`, sections 14.3 and 14.5).

**INVENTED DATA.** Every amount in this folder and in
`../pilot-30/pilot-30.prices.json` is a test value in the documented row
shape. Nothing was ever compared with real supplier data; no real price is in
here.

## Why this folder exists

`expected.json` is the answer sheet of a money test. Its numbers do **not**
come from the code under test:

- not from `@multi-stores/core/supplier-price` (BigInt on scaled integers),
- not from its vector fixture (Python `fractions`),
- not from any file of this repository.

They were worked out by hand first (the working is below) and then recomputed
by `derive.py` with Python `decimal`, precision 60, **with the `Inexact` trap
on**: an operation that would round raises an error instead of answering.
`derive.py` stops on the first number where the hand value and the decimal
value differ, so a price reaches `expected.json` only when both agree.

**Never regenerate `expected.json` from the price function.** If a spec says
the function and this file disagree, redo the row by hand. Either the
function, a rule constant or a fixture row is wrong, or the hand table is; the
table is corrected only by a new hand derivation.

## Files

| File | What | Made by |
|---|---|---|
| `expected.json` | the hand table, the model example, the band rows, and the expected price of every pilot variant | `derive.py` |
| `derive.py` | holds the hand-typed table (`HAND`), checks it, expands it over the pilot | by hand |
| `price-fixture.spec.ts` | sanity of both fixture files; checks the shared function **against** the table | by hand |
| `../pilot-30/pilot-30.prices.json` | supplier price rows of the pilot variants | `../pilot-30/gen-prices.mjs` |
| `../price-seed.mockspec.ts` | loads both files; writes the prices into a throwaway database | by hand |

Regenerating (by hand, never by a build or a test):

```
node ../pilot-30/gen-prices.mjs     # Node 22; only when the rows must change
python derive.py                    # Python 3.10+, standard library only
python derive.py --check            # fails when expected.json is stale
```

A new base in the price rows makes `derive.py` stop ("the pilot has a base the
hand table does not"): work the new base out by hand, add it to `HAND` and to
the tables below.

## The rules

| Key | Currency | Rule |
|---|---|---|
| `default` | SEK | base x 2 x 11.05, rounded **up** to 1 kr (factor 22.1) |
| `default` | EUR | base x 2.5 x 1, rounded **up** to 0.05 |
| `fx_1160` | SEK | base x 2 x 11.60, rounded up to 1 kr (factor 23.2): the rule change of T-D3 |
| `fx_1160` | EUR | unchanged |

`default` is the `DEFAULT_RULE_SET` of `pricing/pricing.constants.ts`; the spec
fails when the two drift apart. The store currency is SEK; EUR is the "other
currency" kept in `SupplierVariant.sale_alt`.

Rounding up to a step: the smallest whole number of steps that is not below
the exact product. A product already on the step stays (221 stays 221).

## Hand working: SEK at 22.1

`base x 22.1 = base x 22 + base x 0.1`. The first sixteen rows are the table
of the design, in its order.

| Base | x 22 | + x 0.1 | exact | up to 1 kr |
|---|---|---|---|---|
| 3.13 | 68.86 | 0.313 | 69.173 | **70** |
| 3.40 | 74.80 | 0.34 | 75.14 | **76** |
| 1.00 | 22.00 | 0.1 | 22.1 | **23** |
| 10.00 | 220.00 | 1 | 221 | **221** |
| 2.00 | 44.00 | 0.2 | 44.2 | **45** |
| 20.00 | 440.00 | 2 | 442 | **442** |
| 0.95 | 20.90 | 0.095 | 20.995 | **21** |
| 4.5248 | 99.5456 | 0.45248 | 99.99808 | **100** |
| 4.5249 | 99.5478 | 0.45249 | 100.00029 | **101** |
| 21.50 | 473.00 | 2.15 | 475.15 | **476** |
| 100.00 | 2200.00 | 10 | 2210 | **2210** |
| 0.01 | 0.22 | 0.001 | 0.221 | **1** |
| 7.69 | 169.18 | 0.769 | 169.949 | **170** |
| 1.06 | 23.32 | 0.106 | 23.426 | **24** |
| 1.62 | 35.64 | 0.162 | 35.802 | **36** |
| 3.24 | 71.28 | 0.324 | 71.604 | **72** |
| 3.90 | 85.80 | 0.39 | 86.19 | **87** |
| 4.40 | 96.80 | 0.44 | 97.24 | **98** |
| 2.50 | 55.00 | 0.25 | 55.25 | **56** |
| 4.00 | 88.00 | 0.4 | 88.4 | **89** |
| 4.25 | 93.50 | 0.425 | 93.925 | **94** |
| 5.00 | 110.00 | 0.5 | 110.5 | **111** |
| 2.37 | 52.14 | 0.237 | 52.377 | **53** |

## Hand working: EUR at 2.5, step 0.05

`base x 2.5 = base x 2 + base / 2`. Steps of 0.05: the exact value divided by
0.05 is the value times 20; round that up to a whole number, divide by 20.

| Base | x 2 | + half | exact | x 20 | up | price |
|---|---|---|---|---|---|---|
| 3.13 | 6.26 | 1.565 | 7.825 | 156.5 | 157 | **7.85** |
| 3.40 | 6.80 | 1.70 | 8.5 | 170 | 170 | **8.50** |
| 1.00 | 2.00 | 0.50 | 2.5 | 50 | 50 | **2.50** |
| 10.00 | 20.00 | 5.00 | 25 | 500 | 500 | **25.00** |
| 2.00 | 4.00 | 1.00 | 5 | 100 | 100 | **5.00** |
| 20.00 | 40.00 | 10.00 | 50 | 1000 | 1000 | **50.00** |
| 0.95 | 1.90 | 0.475 | 2.375 | 47.5 | 48 | **2.40** |
| 4.5248 | 9.0496 | 2.2624 | 11.312 | 226.24 | 227 | **11.35** |
| 4.5249 | 9.0498 | 2.26245 | 11.31225 | 226.245 | 227 | **11.35** |
| 21.50 | 43.00 | 10.75 | 53.75 | 1075 | 1075 | **53.75** |
| 100.00 | 200.00 | 50.00 | 250 | 5000 | 5000 | **250.00** |
| 0.01 | 0.02 | 0.005 | 0.025 | 0.5 | 1 | **0.05** |
| 7.69 | 15.38 | 3.845 | 19.225 | 384.5 | 385 | **19.25** |
| 1.06 | 2.12 | 0.53 | 2.65 | 53 | 53 | **2.65** |
| 1.62 | 3.24 | 0.81 | 4.05 | 81 | 81 | **4.05** |
| 3.24 | 6.48 | 1.62 | 8.1 | 162 | 162 | **8.10** |
| 3.90 | 7.80 | 1.95 | 9.75 | 195 | 195 | **9.75** |
| 4.40 | 8.80 | 2.20 | 11 | 220 | 220 | **11.00** |
| 2.50 | 5.00 | 1.25 | 6.25 | 125 | 125 | **6.25** |
| 4.00 | 8.00 | 2.00 | 10 | 200 | 200 | **10.00** |
| 4.25 | 8.50 | 2.125 | 10.625 | 212.5 | 213 | **10.65** |
| 5.00 | 10.00 | 2.50 | 12.5 | 250 | 250 | **12.50** |
| 2.37 | 4.74 | 1.185 | 5.925 | 118.5 | 119 | **5.95** |

**Float traps.** For 1.06, 1.62 and 3.24 the exact value is already on the
step (53, 81 and 162 steps). Naive float arithmetic
(`ceil(base * 2.5 / 0.05) * 0.05`) lands a hair above the whole number and
answers one step too many: 2.70, 4.10 and 8.15. `expected.json` records those
wrong answers as `float_naive_eur`; `derive.py` and the spec both check that a
float really gives them, so the three rows are known to exercise the trap.

## Hand working: SEK at 23.2 (rate 11.60)

`base x 23.2 = base x 23 + base x 0.2`.

| Base | x 23 | + x 0.2 | exact | up to 1 kr |
|---|---|---|---|---|
| 3.13 | 71.99 | 0.626 | 72.616 | **73** |
| 3.40 | 78.20 | 0.68 | 78.88 | **79** |
| 1.00 | 23.00 | 0.2 | 23.2 | **24** |
| 10.00 | 230.00 | 2 | 232 | **232** |
| 2.00 | 46.00 | 0.4 | 46.4 | **47** |
| 20.00 | 460.00 | 4 | 464 | **464** |
| 0.95 | 21.85 | 0.19 | 22.04 | **23** |
| 4.5248 | 104.0704 | 0.90496 | 104.97536 | **105** |
| 4.5249 | 104.0727 | 0.90498 | 104.97768 | **105** |
| 21.50 | 494.50 | 4.3 | 498.8 | **499** |
| 100.00 | 2300.00 | 20 | 2320 | **2320** |
| 0.01 | 0.23 | 0.002 | 0.232 | **1** |
| 7.69 | 176.87 | 1.538 | 178.408 | **179** |
| 1.06 | 24.38 | 0.212 | 24.592 | **25** |
| 1.62 | 37.26 | 0.324 | 37.584 | **38** |
| 3.24 | 74.52 | 0.648 | 75.168 | **76** |
| 3.90 | 89.70 | 0.78 | 90.48 | **91** |
| 4.40 | 101.20 | 0.88 | 102.08 | **103** |
| 2.50 | 57.50 | 0.5 | 58 | **58** |
| 4.00 | 92.00 | 0.8 | 92.8 | **93** |
| 4.25 | 97.75 | 0.85 | 98.6 | **99** |
| 5.00 | 115.00 | 1 | 116 | **116** |
| 2.37 | 54.51 | 0.474 | 54.984 | **55** |

At this rate the two four-decimal bases land on the same krona (105), so the
400-variant model has seven price levels instead of eight.

## Model example (design 5.1)

Bases 3.40 / 3.90 / 4.40 give 76 / 87 / 98 kr. `base_price` is the lowest,
76.00; the adjustments are 76 - 76 = 0.00, 87 - 76 = 11.00, 98 - 76 = 22.00.

## Band rows (design 9.1 and 14.3)

The store's default bands 0, 10, 20, 25 and 30 %, each rounded up to 1 kr.

| Listed | 10 % | 20 % | 25 % | 30 % |
|---|---|---|---|---|
| 76 | 68.4 → **69** | 60.8 → **61** | 57 → **57** | 53.2 → **54** |
| 87 | 78.3 → **79** | 69.6 → **70** | 65.25 → **66** | 60.9 → **61** |
| 221 | 198.9 → **199** | 176.8 → **177** | 165.75 → **166** | 154.7 → **155** |

## How the pilot prices follow from the table

`derive.py` reads the price rows itself (it does not use the connector's
normaliser): the base of a variant is the confidential box price, or
confidential range 1 when the row has no box price (Stamina). A row in another
currency, a zero, a value that is not a number or no row at all means "no
price". The pilot has 23 distinct bases, exactly the rows above; each priced
variant gets the table price of its base.

Per model:

- `base_price` = the lowest target among the variants that **will be active**.
  An outlet item is inactive when the connection leaves outlet items out, so
  both choices are given: `outlet_excluded` and `outlet_included`. When no
  variant will be active (the outlet-only model, outlet left out) it is the
  lowest target of all.
- `adjustment` = target - `base_price`. It is negative only for a left-out
  outlet item that is cheaper than the base (model `CA6532`).
- A variant without a price has `{ "target": null, "hidden": true }`: it is
  set inactive and no price is written for it. Its stored adjustment is not
  part of this file; the rule is that its stored absolute price does not move.
- A model without any priced variant has `base_price: null`: no price write.

The numbers describe the state after a **first** apply on a freshly imported
pilot with the default price settings of the connection (`confidential`,
`box`). `PO6402` has prices but no product (the import skips it: no title);
its numbers are what a first import would get from the resolver.

Counts (`pilot.counts`): 677 variants, 665 priced, 12 without a price
(5 zero, 5 without a row, 1 other currency, 1 not a number); 30 models,
28 priced, 2 without any price (`SU1070` no rows, `CQ5090` all zero).

## The cases in the price rows

| Case | Where |
|---|---|
| Roly box / pack / unit, three lists | every Roly row; pack and unit far from box in `PA0460` |
| Stamina fixed list | `BO7501`, `MD4007` |
| Stamina range list | `BO7502`, `GO7008`, the 64-character model; two ranges only in `MD4005` |
| Zero price | `PO66030101`; the whole model `CQ5090` |
| Variant without a row | `PO66380101` |
| Row in another currency | `PO66090101` (USD) |
| Price that is not a number | `SU10870101` |
| Whole model without prices | `SU1070` |
| Base with four decimals | `CA1500` (as numbers), `GO7008` (as text) |
| Model example of the design | `CA6424` |
| Float-trap bases | `CA6554`, `CA6696`, `SU1068`, `GO7008` |
| 400 variants, eight price levels | `CA1500` |
| 160 variants, three price levels | `CQ5076` |
| Outlet only / outlet cheaper than the rest | `CA0407` / `CA6532` |
| Smallest base (one step, never zero) and a large one | `PO6614` |
| Account price equal to the confidential price | `SU1091` |
| Price row no variant has | `ZZ00000000` |

## What the spec proves, and in which direction

`price-fixture.spec.ts` (no database):

1. the design's sixteen rows, typed a third time in the spec, equal the table;
2. every table price is **the** price: a whole number of steps, not below the
   exact product and less than one step above it (two inequalities on
   integers, not a second way to compute a price);
3. the connector's own code (shape check, `normalizePriceRow`, `pickPrice`)
   reads every pilot row to the same base and state as `derive.py` read it;
4. the shared `salePrice` gives every table price and every pilot price, and
   `subtractMoney` every adjustment. Here the **function** is under test.

## Limits

- Only the rounding mode `up` is derived. `nearest` is covered by the shared
  package's own vectors, not here.
- No Stamina price uses a brand rule (`scope: ORIGIN`): both rule sets hold
  GLOBAL rules only.
- No expected value exists for the connection settings `customer` or the
  `pack` / `unit` tiers. The seed helper can write them; the prices are then
  not in this file.
- Nothing here says a real supplier row looks like these rows.
