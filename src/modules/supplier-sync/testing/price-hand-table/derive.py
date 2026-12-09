"""
Derives testing/price-hand-table/expected.json: the sale prices the pilot
fixture MUST end with, obtained WITHOUT the code under test.

Run by hand, never by a build or a test (Python 3.10+, standard library only):
    python derive.py            writes expected.json
    python derive.py --check    fails when expected.json differs from a fresh run

Independence (plans/namez-business/PHASE3-DESIGN.md, section 14.3):
  * no project code is imported or called, and no output of the shared price
    function (@multi-stores/core/supplier-price) or of its vector fixture is
    read. The shared function is BigInt arithmetic on scaled integers in
    TypeScript; its vectors come from Python `fractions`. This file uses a
    third formulation: Python `decimal` with the Inexact trap ON, so any
    operation that would round raises instead of answering;
  * every price of the 23 distinct supplier bases was FIRST worked out by
    hand (the long multiplications are written out in README.md) and typed
    into HAND below. The script recomputes each one and stops on the first
    disagreement, so a number reaches expected.json only when the hand value
    and the decimal value agree;
  * which base a variant has is read from the price ROWS by the small reader
    below (confidential box price, else confidential range 1), not by the
    connector's normaliser.

INVENTED DATA: every amount is a test value, nothing here is a real price.
"""

import json
import sys
from decimal import ROUND_CEILING, Context, Decimal, Inexact, InvalidOperation
from pathlib import Path

HERE = Path(__file__).resolve().parent
PILOT = HERE.parent / "pilot-30"
OUT = HERE / "expected.json"

# Exact arithmetic or no answer: 60 digits is far more than any product here
# needs, and Inexact turns a silent rounding into an error.
CTX = Context(prec=60, traps=[Inexact, InvalidOperation])

# -- The rules (the owner's rule, design section 0) ---------------------------

SEK = {"multiplier": "2", "fx_rate": "11.05", "round_step": "1", "round_mode": "up"}
SEK_1160 = {**SEK, "fx_rate": "11.60"}
EUR = {"multiplier": "2.5", "fx_rate": "1", "round_step": "0.05", "round_mode": "up"}
RULE_SETS = {
    "default": {"SEK": SEK, "EUR": EUR},
    # The rule change of T-D3: only the SEK rate moves.
    "fx_1160": {"SEK": SEK_1160, "EUR": EUR},
}
STORE_CURRENCY = "SEK"

# -- The hand table -----------------------------------------------------------
# base: (exact SEK at 22.1, SEK, exact EUR at 2.5, EUR, exact SEK at 23.2, SEK)
# Typed from the hand working in README.md. The first sixteen are the rows of
# the design (14.3), in its order; the last seven are the other pilot bases.

HAND = {
    "3.13": ("69.173", "70", "7.825", "7.85", "72.616", "73"),
    "3.40": ("75.14", "76", "8.5", "8.50", "78.88", "79"),
    "1.00": ("22.1", "23", "2.5", "2.50", "23.2", "24"),
    "10.00": ("221", "221", "25", "25.00", "232", "232"),
    "2.00": ("44.2", "45", "5", "5.00", "46.4", "47"),
    "20.00": ("442", "442", "50", "50.00", "464", "464"),
    "0.95": ("20.995", "21", "2.375", "2.40", "22.04", "23"),
    "4.5248": ("99.99808", "100", "11.312", "11.35", "104.97536", "105"),
    "4.5249": ("100.00029", "101", "11.31225", "11.35", "104.97768", "105"),
    "21.50": ("475.15", "476", "53.75", "53.75", "498.8", "499"),
    "100.00": ("2210", "2210", "250", "250.00", "2320", "2320"),
    "0.01": ("0.221", "1", "0.025", "0.05", "0.232", "1"),
    "7.69": ("169.949", "170", "19.225", "19.25", "178.408", "179"),
    "1.06": ("23.426", "24", "2.65", "2.65", "24.592", "25"),
    "1.62": ("35.802", "36", "4.05", "4.05", "37.584", "38"),
    "3.24": ("71.604", "72", "8.1", "8.10", "75.168", "76"),
    # -- not in the design's table --
    "3.90": ("86.19", "87", "9.75", "9.75", "90.48", "91"),
    "4.40": ("97.24", "98", "11", "11.00", "102.08", "103"),
    "2.50": ("55.25", "56", "6.25", "6.25", "58", "58"),
    "4.00": ("88.4", "89", "10", "10.00", "92.8", "93"),
    "4.25": ("93.925", "94", "10.625", "10.65", "98.6", "99"),
    "5.00": ("110.5", "111", "12.5", "12.50", "116", "116"),
    "2.37": ("52.377", "53", "5.925", "5.95", "54.984", "55"),
}
DESIGN_ROWS = 16

# What naive float arithmetic answers for the EUR rule on the three bases the
# design names (ceil(base * 2.5 / 0.05) * 0.05). Typed from the design.
FLOAT_TRAPS_EUR = {"1.06": "2.70", "1.62": "4.10", "3.24": "8.15"}

# Band prices on top of a listed SEK price (design 9.1, 14.3): the store's
# default bands, ceil(listed x (1 - pct/100)) to 1 kr. Worked by hand.
BAND_PCTS = [0, 10, 20, 25, 30]
BANDS_HAND = {
    "76": ["76", "69", "61", "57", "54"],
    "87": ["87", "79", "70", "66", "61"],
    "221": ["221", "199", "177", "166", "155"],
}

# The model example of the design (5.1).
MODEL_EXAMPLE_HAND = {
    "bases": ["3.40", "3.90", "4.40"],
    "targets": ["76.00", "87.00", "98.00"],
    "base_price": "76.00",
    "adjustments": ["0.00", "11.00", "22.00"],
}


def fail(text):
    sys.exit(f"derive.py: {text}")


def money(value):
    """A Decimal as text with two places; refuses anything finer."""
    return str(CTX.quantize(value, Decimal("0.01")))


def plain(value):
    """A Decimal as plain text without trailing zeros ('3.4', '10', '0.01')."""
    text = format(value, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text


def exact_and_sale(base, rule):
    """(exact product, rounded up to the step) for one base, both Decimal."""
    if rule["round_mode"] != "up":
        fail("only the mode `up` is derived here")
    b = Decimal(base)
    if b <= 0:
        fail(f"a base must be positive: {base}")
    exact = CTX.multiply(CTX.multiply(b, Decimal(rule["multiplier"])), Decimal(rule["fx_rate"]))
    step = Decimal(rule["round_step"])
    steps = CTX.divide(exact, step).to_integral_value(rounding=ROUND_CEILING)
    return exact, CTX.multiply(steps, step)


def check_hand_table():
    """Every hand value must equal the decimal value. Returns the table rows."""
    rows = []
    for index, (base, hand) in enumerate(HAND.items()):
        exact_sek, sek, exact_eur, eur, exact_1160, sek_1160 = hand
        got = {
            "SEK": exact_and_sale(base, SEK),
            "EUR": exact_and_sale(base, EUR),
            "SEK_1160": exact_and_sale(base, SEK_1160),
        }
        pairs = [
            ("exact SEK", exact_sek, got["SEK"][0]),
            ("SEK", sek, got["SEK"][1]),
            ("exact EUR", exact_eur, got["EUR"][0]),
            ("EUR", eur, got["EUR"][1]),
            ("exact SEK at 11.60", exact_1160, got["SEK_1160"][0]),
            ("SEK at 11.60", sek_1160, got["SEK_1160"][1]),
        ]
        for name, by_hand, by_decimal in pairs:
            if Decimal(by_hand) != by_decimal:
                fail(f"base {base}, {name}: by hand {by_hand}, by decimal {by_decimal}")
        naive = None
        if base in FLOAT_TRAPS_EUR:
            import math

            naive = f"{math.ceil(float(base) * 2.5 / 0.05) * 0.05:.2f}"
            if naive != FLOAT_TRAPS_EUR[base]:
                fail(f"base {base}: the float result is {naive}, the design says {FLOAT_TRAPS_EUR[base]}")
            if naive == money(got["EUR"][1]):
                fail(f"base {base} is not a float trap")
        rows.append(
            {
                "base": base,
                "in_design": index < DESIGN_ROWS,
                "exact": {
                    "default": {"SEK": plain(got["SEK"][0]), "EUR": plain(got["EUR"][0])},
                    "fx_1160": {"SEK": plain(got["SEK_1160"][0]), "EUR": plain(got["EUR"][0])},
                },
                "default": {"SEK": money(got["SEK"][1]), "EUR": money(got["EUR"][1])},
                "fx_1160": {"SEK": money(got["SEK_1160"][1]), "EUR": money(got["EUR"][1])},
                "float_naive_eur": naive,
            }
        )
    return rows


def check_bands():
    rows = []
    for listed, hand in BANDS_HAND.items():
        prices = []
        for pct in BAND_PCTS:
            value = CTX.divide(CTX.multiply(Decimal(listed), Decimal(100 - pct)), Decimal(100))
            prices.append(value.to_integral_value(rounding=ROUND_CEILING))
        if [Decimal(h) for h in hand] != prices:
            fail(f"bands of {listed}: by hand {hand}, by decimal {[str(p) for p in prices]}")
        rows.append({"listed": money(Decimal(listed)), "prices": [money(p) for p in prices]})
    return rows


def check_model_example(table):
    by_base = {row["base"]: row["default"]["SEK"] for row in table}
    targets = [by_base[b] for b in MODEL_EXAMPLE_HAND["bases"]]
    low = min(Decimal(t) for t in targets)
    adjustments = [money(CTX.subtract(Decimal(t), low)) for t in targets]
    got = {
        "bases": MODEL_EXAMPLE_HAND["bases"],
        "targets": targets,
        "base_price": money(low),
        "adjustments": adjustments,
    }
    if got != MODEL_EXAMPLE_HAND:
        fail(f"model example: by hand {MODEL_EXAMPLE_HAND}, by decimal {got}")
    return got


# -- The pilot: which base each variant has (read from the rows) ---------------

EXPECTED_CURRENCY = "EUR"


def read_amount(value):
    """A row amount as Decimal; None when absent; 'unparsed' when not a number."""
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return "unparsed"
    if isinstance(value, (int, Decimal)):
        return Decimal(value)
    if isinstance(value, str):
        try:
            number = Decimal(value.strip())
        except InvalidOperation:
            return "unparsed"
        return number if number.is_finite() and number >= 0 else "unparsed"
    return "unparsed"


def pick_base(row):
    """(price_state, base) of one row: confidential, box tier, else range 1."""
    if row is None:
        return "empty", None
    if row.get("Currency") != EXPECTED_CURRENCY:
        return "currency", None
    box = read_amount(row.get("price_box_conf"))
    first_range = read_amount(row.get("price_1_conf"))
    amount = box if isinstance(box, Decimal) else first_range
    if not isinstance(amount, Decimal):
        any_unparsed = "unparsed" in (box, first_range)
        return ("unparsed" if any_unparsed else "empty"), None
    if amount == 0:
        return "zero", None
    if -amount.as_tuple().exponent > 4:
        fail(f"a base with more than four places: {row['Productcode']}")
    return "ok", amount


def hand_key(base):
    """The HAND key of a base ('3.4' -> '3.40'); stops on an unknown base."""
    for key in HAND:
        if Decimal(key) == base:
            return key
    fail(f"the pilot has a base the hand table does not: {base}")


def build_pilot(table):
    # parse_float keeps the literal of a JSON number: no float is ever made.
    load = lambda name: json.loads((PILOT / name).read_text("utf8"), parse_float=Decimal)
    ledger = load("pilot-30.ledger.json")
    price_file = load("pilot-30.prices.json")
    rows = {}
    for row in price_file["rows"]:
        rows.setdefault(row["Productcode"], row)  # the first row of a code wins

    by_base = {row["base"]: row for row in table}
    models = {}
    for m in ledger["models"]:
        text = m["raw"]["text"][ledger["langs"][0]]
        models[m["supplier_code"]] = {
            "origin": m["origin"],
            # The import skips a model without a title in the text language.
            "product": bool(text.get("title_src")),
            "variants": [],
        }

    variants = {}
    states = {}
    for v in ledger["variants"]:
        state, base = pick_base(rows.get(v["supplier_sku"]))
        states[state] = states.get(state, 0) + 1
        models[v["model_code"]]["variants"].append(v["supplier_sku"])
        variants[v["supplier_sku"]] = {
            "model_code": v["model_code"],
            "price_state": state,
            "base": None if base is None else plain(base),
            "outlet": v["raw"].get("outlet") is True,
            "_key": None if base is None else hand_key(base),
        }

    expected = {}
    for rule_key in RULE_SETS:
        per_model = {}
        for code, model in models.items():
            targets = {}
            for sku in model["variants"]:
                key = variants[sku]["_key"]
                if key is not None:
                    targets[sku] = by_base[key][rule_key]
            if not targets:
                per_model[code] = {
                    "priced": False,
                    "base_price": {"outlet_excluded": None, "outlet_included": None},
                    "variants": {sku: {"target": None, "hidden": True} for sku in model["variants"]},
                }
                continue
            every = [Decimal(t[STORE_CURRENCY]) for t in targets.values()]
            kept = [
                Decimal(t[STORE_CURRENCY])
                for sku, t in targets.items()
                if not variants[sku]["outlet"]
            ]
            # Lowest target among the variants that will be active; when none
            # will be (an outlet-only model with outlet left out): of all.
            low = {
                "outlet_excluded": min(kept) if kept else min(every),
                "outlet_included": min(every),
            }
            out = {}
            for sku in model["variants"]:
                if sku not in targets:
                    out[sku] = {"target": None, "hidden": True}
                    continue
                target = Decimal(targets[sku][STORE_CURRENCY])
                out[sku] = {
                    "target": money(target),
                    "alt": {c: a for c, a in targets[sku].items() if c != STORE_CURRENCY},
                    "adjustment": {mode: money(CTX.subtract(target, base)) for mode, base in low.items()},
                }
            per_model[code] = {
                "priced": True,
                "base_price": {mode: money(base) for mode, base in low.items()},
                "variants": out,
            }
        expected[rule_key] = per_model

    for v in variants.values():
        del v["_key"]
    default = expected["default"]
    counts = {
        "models": len(models),
        "models_with_product": sum(1 for m in models.values() if m["product"]),
        "models_priced": sum(1 for m in default.values() if m["priced"]),
        "models_unpriced": sum(1 for m in default.values() if not m["priced"]),
        "variants": len(variants),
        "variants_priced": states.get("ok", 0),
        "variants_unpriced": len(variants) - states.get("ok", 0),
        "by_price_state": {k: states.get(k, 0) for k in ["ok", "zero", "unparsed", "empty", "currency"]},
        "outlet_variants": sum(1 for v in variants.values() if v["outlet"]),
        "distinct_bases": len({v["base"] for v in variants.values() if v["base"] is not None}),
    }
    return {
        "store_currency": STORE_CURRENCY,
        "counts": counts,
        "models": {
            code: {"origin": m["origin"], "product": m["product"], "variants": len(m["variants"])}
            for code, m in models.items()
        },
        "variants": variants,
        "expected": expected,
    }


def build():
    table = check_hand_table()
    return {
        "notice": "INVENTED DATA. Expected sale prices of the pilot price fixture, derived without the code under test: by hand first, then by derive.py (Python decimal, exact or no answer). See README.md. Never regenerate this file from the shared price function.",
        "source": "documented",
        "compared_with_real_data": False,
        "generator": "derive.py",
        "method": {
            "hand": "Long multiplication written out in README.md for the 23 distinct bases, three rules each.",
            "decimal": "Python decimal, precision 60, Inexact trapped; ceil of exact / step.",
            "not_used": "@multi-stores/core/supplier-price, its vector fixture, any project code.",
        },
        "rule_sets": RULE_SETS,
        "hand_table": table,
        "model_example": check_model_example(table),
        "bands": {"pcts": BAND_PCTS, "round_step": "1", "rows": check_bands()},
        "pilot": build_pilot(table),
    }


def main():
    text = json.dumps(build(), indent=1, ensure_ascii=False) + "\n"
    if "--check" in sys.argv[1:]:
        if not OUT.exists() or OUT.read_text("utf8") != text:
            fail("expected.json differs from a fresh derivation")
        print("expected.json matches a fresh derivation")
        return
    OUT.write_text(text, "utf8", newline="\n")
    data = json.loads(text)
    print(
        f"hand rows {len(data['hand_table'])}, pilot variants {data['pilot']['counts']['variants']}"
        f" ({data['pilot']['counts']['variants_priced']} priced)"
    )


if __name__ == "__main__":
    main()
