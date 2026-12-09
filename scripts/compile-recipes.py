"""Compile a versioned recipe catalog from Wago's exports of a specific WoW build."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import csv
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import shutil
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


BUILDS = {
    "forever": "1.60.1.71346",
    "classicEra": "1.15.9.70576",
    "anniversary": "2.5.6.70577",
    "classic": "5.5.4.71060",
    "retail": "12.1.5.70961",
}
PROFESSIONS = {40, 129, 164, 165, 171, 182, 185, 186, 197, 202, 333, 356, 393, 755, 773, 794}
# Common unlimited-stock reagents already priced by MarketSync. Use the
# build's unit buy price wherever the item still has this vendor price.
VENDOR_REAGENTS = {159, 1179, 2320, 2321, 2604, 2605, 2678, 2692, 2880, 3081, 3371, 3372,
                   3466, 3713, 3857, 4289, 4291, 4399, 4400, 8925, 14341, 38682, 39354}
CREATE_ITEM = {24, 157}
ENCHANTING = 333
SKIP_NAME_RE = re.compile(r"\b(?:DNT|NYI|UNUSED|REUSE)\b|\(OLD\)", re.IGNORECASE)
TABLES = ("SkillLine", "SkillLineAbility", "SpellName", "SpellReagents", "SpellEffect", "ItemSparse")


def download_tables(directory, build):
    directory.mkdir(parents=True, exist_ok=True)
    for table in TABLES:
        destination = directory / f"{table}.csv"
        if destination.is_file():
            continue
        temporary = destination.with_suffix(".csv.tmp")
        url = f"https://wago.tools/db2/{table}/csv?build={build}"
        request = Request(url, headers={"User-Agent": "MarketSyncData/1.0"})
        with urlopen(request, timeout=90) as response, temporary.open("wb") as stream:
            shutil.copyfileobj(response, stream)
        with temporary.open(encoding="utf-8-sig") as stream:
            if len(stream.readline().split(",")) < 2:
                raise ValueError(f"{table} {build} did not return CSV data")
        temporary.replace(destination)


def rows(directory, table):
    with (directory / f"{table}.csv").open(encoding="utf-8-sig", newline="") as stream:
        yield from csv.DictReader(stream)


def integer(row, field):
    return int(row.get(field) or "0")


def read_materials(row):
    materials = Counter()
    for reagent in sorted(key for key in row if re.fullmatch(r"Reagent_\d+", key)):
        item = integer(row, reagent)
        quantity = integer(row, reagent.replace("Reagent_", "ReagentCount_", 1))
        if quantity > 0:
            if item <= 0:
                return None
            materials[item] += quantity
    return [[item, quantity] for item, quantity in sorted(materials.items())]


def create_item_yield(row, flavor):
    """(fewest, most) items one cast creates, or (0, 0) when it cannot be read.

    Classic Era and TBC store the amount as base + a die roll of 1..EffectDieSides
    (base + 1 without a die), so Heavy Dynamite (base 0, 5 sides) makes 1-5.
    Later builds (including Forever 1.60) store a base and a Variance:
    base x (1 - Variance/2) up to base x (1 + Variance/2). When EffectBasePointsF
    is left at 0 with Variance 0 on a SPELL_EFFECT_CREATE_ITEM row (as on Forever's
    SAF-T, EZ-Thro, and Basic Campfire Kit spells), the server creates 1 item.
    """
    if flavor in {"classicEra", "anniversary"}:
        base = float(row.get("EffectBasePoints") or "0") or float(row.get("EffectBasePointsF") or "0")
        sides = int(float(row.get("EffectDieSides") or "0"))
        low, high = base + 1, base + max(1, sides)
    else:
        base = float(row.get("EffectBasePointsF") or "0") or float(row.get("EffectBasePoints") or "0")
        variance = float(row.get("Variance") or "0")
        if base == 0 and variance == 0:
            return 1, 1
        if variance == 0:
            low = high = base
        else:
            low, high = base * (1 - variance / 2), base * (1 + variance / 2)
    if low == high and not float(low).is_integer():
        return 0, 0
    low, high = round(low), round(high)
    if low <= 0 or high < low:
        return 0, 0
    return low, high


def parse_tooltip_sell_price(tooltip):
    if not tooltip:
        return 0
    match = re.search(r"Sell Price:(.*?)(?:</div>|</td>|</tr>|$)", tooltip, re.IGNORECASE | re.DOTALL)
    if not match:
        return 0
    segment = match.group(1)
    gold = sum(int(v) for v in re.findall(r'class="moneygold">(\d+)<', segment))
    silver = sum(int(v) for v in re.findall(r'class="moneysilver">(\d+)<', segment))
    copper = sum(int(v) for v in re.findall(r'class="moneycopper">(\d+)<', segment))
    return gold * 10000 + silver * 100 + copper


def resolve_missing_wowhead_forever(directory, missing_ids):
    """Resolve Forever items missing from Wago's ItemSparse (server-hotfixed DBCache items)."""
    cache_path = directory / "wowhead_items.json"
    cache = json.loads(cache_path.read_text(encoding="utf-8")) if cache_path.is_file() else {}
    pending = sorted(item_id for item_id in missing_ids if str(item_id) not in cache)

    def fetch_one(item_id):
        url = f"https://nether.wowhead.com/forever/tooltip/item/{item_id}"
        request = Request(url, headers={"User-Agent": "MarketSyncData/1.0"})
        try:
            with urlopen(request, timeout=10) as response:
                data = json.load(response)
            name = (data.get("name") or "").strip()
            if not name:
                return str(item_id), None
            return str(item_id), {
                "name": name,
                "sellPrice": parse_tooltip_sell_price(data.get("tooltip", "")),
            }
        except HTTPError as error:
            if error.code == 404:
                return str(item_id), None
            return None
        except (URLError, TimeoutError, ValueError):
            return None

    if pending:
        with ThreadPoolExecutor(max_workers=10) as pool:
            for result in pool.map(fetch_one, pending):
                if result is not None:
                    key, value = result
                    cache[key] = value
        cache_path.write_text(json.dumps(cache, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    resolved_items = {}
    resolved_sell = {}
    for item_id in missing_ids:
        entry = cache.get(str(item_id))
        if isinstance(entry, dict) and entry.get("name"):
            name = entry["name"].strip()
            if name and not SKIP_NAME_RE.search(name):
                resolved_items[item_id] = name
                if entry.get("sellPrice", 0) > 0:
                    resolved_sell[item_id] = int(entry["sellPrice"])
    return resolved_items, resolved_sell


def compile_catalog(directory, flavor, build, resolve_missing=False):
    skills = {integer(row, "ID"): row for row in rows(directory, "SkillLine")}

    def root_skill(skill):
        seen = set()
        while skill and skill not in seen and skill in skills:
            if skill in PROFESSIONS:
                return skill
            seen.add(skill)
            skill = integer(skills[skill], "ParentSkillLineID")
        return None

    abilities = {}
    for row in rows(directory, "SkillLineAbility"):
        skill = root_skill(integer(row, "SkillLine"))
        if skill:
            abilities.setdefault(integer(row, "Spell"), skill)

    reagents = {}
    for row in rows(directory, "SpellReagents"):
        spell = integer(row, "SpellID")
        if spell in abilities:
            materials = read_materials(row)
            if materials or materials is None:
                if spell in reagents and reagents[spell] != materials:
                    reagents[spell] = None
                else:
                    reagents[spell] = materials

    spell_names = {
        integer(row, "ID"): row["Name_lang"]
        for row in rows(directory, "SpellName") if integer(row, "ID") in reagents
    }

    effects = defaultdict(dict)
    for row in rows(directory, "SpellEffect"):
        spell = integer(row, "SpellID")
        if spell not in reagents or integer(row, "DifficultyID") != 0:
            continue
        item = integer(row, "EffectItemType")
        if integer(row, "Effect") not in CREATE_ITEM:
            continue
        index = integer(row, "EffectIndex")
        if item > 0:
            effects[spell][index] = (item, *create_item_yield(row, flavor))
        else:
            effects[spell][index] = (0, 0, 0)

    recipes = []
    # Enchanting spells that enchant gear make no item to sell, so they are not
    # recipes here, but their reagent cost is still worth showing.
    enchants = []
    counts = Counter()
    unsupported = Counter()
    seen = set()
    item_ids = set()
    for spell, materials in sorted(reagents.items()):
        skill = abilities[spell]
        name = spell_names.get(spell, "").strip()
        if not name or SKIP_NAME_RE.search(name):
            continue
        outputs = effects[spell]
        if skill == ENCHANTING and materials and not outputs:
            enchants.append({"id": spell, "name": name, "reagents": materials})
            item_ids.update(ingredient for ingredient, _ in materials)
        if not materials or len(outputs) != 1:
            unsupported[skill] += 1
            continue
        item, low, high = next(iter(outputs.values()))
        if not low or any(ingredient == item for ingredient, _ in materials):
            unsupported[skill] += 1
            continue
        signature = (skill, item, low, high, tuple(map(tuple, materials)))
        if signature in seen:
            continue
        seen.add(signature)
        recipe = {"id": spell, "profession": skill, "name": name, "itemId": item, "reagents": materials}
        if low == high:
            recipe["yield"] = low
        else:
            # A random amount from low to high, each equally likely (a die roll).
            # "yield" is the average, used to plan how many crafts are needed.
            recipe["yield"] = (low + high) / 2
            recipe["yieldMin"] = low
            recipe["yieldMax"] = high
        recipes.append(recipe)
        item_ids.update([item, *(ingredient for ingredient, _ in materials)])

    items = {}
    vendor_prices = {}
    sell_prices = {}
    for row in rows(directory, "ItemSparse"):
        item = integer(row, "ID")
        if item not in item_ids:
            continue
        name = row["Display_lang"].strip()
        if name and not SKIP_NAME_RE.search(name):
            items[item] = name
        price = integer(row, "BuyPrice")
        if item in VENDOR_REAGENTS and price > 0:
            vendor_prices[item] = price // max(1, integer(row.get("BuyCount") and row or {}, "BuyCount") or 1)
        sell = integer(row, "SellPrice")
        if sell > 0:
            sell_prices[item] = sell

    if resolve_missing and flavor == "forever":
        missing = item_ids - items.keys()
        if missing:
            extra_items, extra_sell = resolve_missing_wowhead_forever(directory, missing)
            items.update(extra_items)
            for item_id, sell in extra_sell.items():
                sell_prices.setdefault(item_id, sell)

    verified = []
    for recipe in recipes:
        skill = recipe["profession"]
        if recipe["itemId"] not in items or any(item not in items for item, _ in recipe["reagents"]):
            # Some build tables retain inactive recipes for items missing from that build.
            unsupported[skill] += 1
            continue
        verified.append(recipe)
        counts[skill] += 1
    enchants = [enchant for enchant in enchants if all(item in items for item, _ in enchant["reagents"])]
    published_items = {
        item for recipe in verified for item in [recipe["itemId"], *(item for item, _ in recipe["reagents"])]
    } | {item for enchant in enchants for item, _ in enchant["reagents"]}
    output_items = {recipe["itemId"] for recipe in verified}
    professions = [
        {"id": skill, "name": skills[skill]["DisplayName_lang"], "recipeCount": counts[skill],
         "unsupportedCount": unsupported[skill]}
        for skill in PROFESSIONS if skill in skills
    ]
    return {"version": 1, "flavor": flavor, "build": build,
            "professions": sorted(professions, key=lambda record: record["name"]),
            "recipes": verified, "items": {item: name for item, name in items.items() if item in published_items},
            "vendorPrices": {item: price for item, price in vendor_prices.items() if item in published_items},
            "sellPrices": {item: price for item, price in sell_prices.items() if item in output_items},
            "enchants": sorted(enchants, key=lambda enchant: enchant["name"])}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db2-root", type=Path, required=True,
                        help="Folder with one subdirectory per build containing the six DB2 CSV exports")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "datasets")
    parser.add_argument("--flavor", choices=BUILDS)
    parser.add_argument("--build", help="Override the pinned build for one flavor")
    parser.add_argument("--download", action="store_true", help="Download missing Wago CSV files for the selected builds")
    parser.add_argument("--resolve-missing-items", action="store_true",
                        help="Resolve Forever items missing from ItemSparse via Wowhead Forever tooltips")
    args = parser.parse_args()
    if args.build and (not args.flavor or not re.fullmatch(r"\d+\.\d+\.\d+\.\d+", args.build)):
        parser.error("--build requires --flavor and a four-part WoW build number")
    for flavor in [args.flavor] if args.flavor else BUILDS:
        build = args.build or BUILDS[flavor]
        directory = args.db2_root / build
        if args.download:
            download_tables(directory, build)
        catalog = compile_catalog(directory, flavor, build, resolve_missing=args.resolve_missing_items)
        if not catalog["recipes"]:
            raise ValueError(f"{flavor} {build} had no fixed-output recipes")
        destination = args.output / flavor / "recipes.json"
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.with_suffix(".json.tmp")
        temporary.write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
        temporary.replace(destination)
        print(f"{flavor} {build}: {len(catalog['recipes'])} recipes, {len(catalog['enchants'])} enchants across "
              f"{sum(p['recipeCount'] > 0 for p in catalog['professions'])} professions")


if __name__ == "__main__":
    main()
