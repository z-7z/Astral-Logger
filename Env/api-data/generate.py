#!/usr/bin/env python3
"""Generate compact Roblox API data files for lazy parsing from a Luau runtime.

Source: MaximumADHD/Roblox-Client-Tracker API-Dump.json (public mirror of the
Roblox client API dump). See README.md in this directory for the file format.

Usage:
    python3 generate.py                 # download the dump and regenerate
    python3 generate.py --input dump.json   # regenerate from a local copy

The script fails loudly on unknown tags / security levels / delimiters in
names, so a future dump change cannot silently corrupt the encoding: extend
the dictionaries below (appending only, to keep existing bits stable) and
update README.md.
"""

import argparse
import collections
import hashlib
import json
import pathlib
import sys
import urllib.request

SOURCE_URL = (
    "https://raw.githubusercontent.com/MaximumADHD/"
    "Roblox-Client-Tracker/roblox/API-Dump.json"
)
OUT_DIR = pathlib.Path(__file__).resolve().parent

# Bit order is part of the format: append new tags at the end only.
CLASS_TAGS = [
    "NotCreatable",
    "Service",
    "Deprecated",
    "NotBrowsable",
    "NotReplicated",
    "PlayerReplicated",
]
MEMBER_TAGS = [
    "ReadOnly",
    "Hidden",
    "NotScriptable",
    "Deprecated",
    "NotReplicated",
    "NotBrowsable",
    "Yields",
    "NoYield",
    "CanYield",
    "CustomLuaState",
]
ENUM_TAGS = ["Deprecated"]

SECURITY_CODES = {
    "None": "-",
    "RobloxScriptSecurity": "R",
    "PluginSecurity": "P",
    "RobloxSecurity": "S",
    "LocalUserSecurity": "L",
    "NotAccessibleSecurity": "X",
}

B36 = "0123456789abcdefghijklmnopqrstuvwxyz"


def b36(n: int) -> str:
    if n == 0:
        return "0"
    out = ""
    while n:
        n, r = divmod(n, 36)
        out = B36[r] + out
    return out


def unb36(s: str) -> int:
    return int(s, 36) if s else 0


def tag_bits(tags, dictionary, what):
    bits = 0
    for tag in tags or []:
        if tag not in dictionary:
            sys.exit(f"unknown {what} tag {tag!r}: extend the dictionary in generate.py")
        bits |= 1 << dictionary.index(tag)
    return bits


def check_name(name, forbidden, what):
    bad = [ch for ch in forbidden if ch in name]
    if bad or not name:
        sys.exit(f"{what} name {name!r} contains delimiter(s) {bad}: format needs escaping")


def trim_fields(fields):
    """Drop trailing empty fields; keep interior empties as positional holes."""
    while fields and fields[-1] == "":
        fields.pop()
    return "|".join(fields)


def collect_types(classes):
    counts = collections.Counter()

    def add(t):
        if isinstance(t, list):
            for x in t:
                add(x)
        elif t:
            counts[(t["Category"], t["Name"])] += 1

    for cls in classes:
        for m in cls["Members"]:
            add(m.get("ValueType"))
            add(m.get("ReturnType"))
            for p in m.get("Parameters", []):
                add(p["Type"])
    # Most frequent first so common types get 1-char codes; name tiebreak
    # keeps the ordering deterministic for a given dump.
    return sorted(counts, key=lambda k: (-counts[k], k[0], k[1]))


def security_pair(member):
    sec = member.get("Security") or {}
    if not isinstance(sec, dict):
        sys.exit(f"property {member['Name']!r} has non-dict Security: {sec!r}")
    pair = ""
    for side in ("Read", "Write"):
        level = sec.get(side, "None")
        if level not in SECURITY_CODES:
            sys.exit(f"unknown security level {level!r}")
        pair += SECURITY_CODES[level]
    return "" if pair == "--" else pair


def security_single(member):
    level = member.get("Security") or "None"
    if isinstance(level, dict):
        sys.exit(f"member {member['Name']!r} has dict Security: {level!r}")
    if level not in SECURITY_CODES:
        sys.exit(f"unknown security level {level!r}")
    code = SECURITY_CODES[level]
    return "" if code == "-" else code


def encode_params(member, type_code):
    parts = []
    for p in member.get("Parameters", []):
        check_name(p["Name"], "|;:?", "parameter")
        optional = "?" if "Default" in p else ""
        parts.append(f"{p['Name']}{optional}:{type_code(p['Type'])}")
    return ";".join(parts)


def generate(dump, dump_sha256):
    classes = dump["Classes"]
    enums = dump["Enums"]
    types = collect_types(classes)
    type_index = {t: i for i, t in enumerate(types)}

    def type_code(t):
        return b36(type_index[(t["Category"], t["Name"])])

    class_index = {}
    for i, cls in enumerate(classes):
        check_name(cls["Name"], "|@\n", "class")
        if cls["Name"] in class_index:
            sys.exit(f"duplicate class {cls['Name']!r}")
        class_index[cls["Name"]] = i

    files = {}

    files["types.txt"] = "".join(f"{cat}:{name}\n" for cat, name in types)

    lines = []
    for cls in classes:
        sup = cls["Superclass"]
        if sup == "<<<ROOT>>>":
            sup_code = ""
        elif sup in class_index:
            sup_code = b36(class_index[sup])
        else:
            sys.exit(f"class {cls['Name']!r} has unknown superclass {sup!r}")
        bits = tag_bits(cls.get("Tags"), CLASS_TAGS, "class")
        lines.append(trim_fields([cls["Name"], sup_code, b36(bits) if bits else ""]))
    files["classes.txt"] = "\n".join(lines) + "\n"

    def member_sections(member_types, encode):
        out = []
        for cls in classes:
            members = [m for m in cls["Members"] if m["MemberType"] in member_types]
            if not members:
                continue
            out.append("@" + cls["Name"])
            for m in members:
                check_name(m["Name"], "|;\n", "member")
                if m["Name"].startswith(("@", "~")):
                    sys.exit(f"member name {m['Name']!r} starts with a reserved prefix")
                out.append(encode(m))
        return "\n".join(out) + "\n"

    def encode_property(m):
        bits = tag_bits(m.get("Tags"), MEMBER_TAGS, "member")
        return trim_fields([
            m["Name"],
            type_code(m["ValueType"]),
            b36(bits) if bits else "",
            security_pair(m),
        ])

    def encode_function(m):
        ret = m["ReturnType"]
        ret_codes = ",".join(type_code(t) for t in (ret if isinstance(ret, list) else [ret]))
        bits = tag_bits(m.get("Tags"), MEMBER_TAGS, "member")
        name = ("~" if m["MemberType"] == "Callback" else "") + m["Name"]
        return trim_fields([
            name,
            ret_codes,
            encode_params(m, type_code),
            b36(bits) if bits else "",
            security_single(m),
        ])

    def encode_event(m):
        bits = tag_bits(m.get("Tags"), MEMBER_TAGS, "member")
        return trim_fields([
            m["Name"],
            encode_params(m, type_code),
            b36(bits) if bits else "",
            security_single(m),
        ])

    files["properties.txt"] = member_sections({"Property"}, encode_property)
    files["functions.txt"] = member_sections({"Function", "Callback"}, encode_function)
    files["events.txt"] = member_sections({"Event"}, encode_event)

    lines = []
    for enum in enums:
        check_name(enum["Name"], "|\n", "enum")
        bits = tag_bits(enum.get("Tags"), ENUM_TAGS, "enum")
        items = []
        prev = -1
        for item in enum["Items"]:
            check_name(item["Name"], "|,=\n", "enum item")
            # Bare name means value == previous value + 1 (first item: 0).
            if item["Value"] == prev + 1:
                items.append(item["Name"])
            else:
                items.append(f"{item['Name']}={item['Value']}")
            prev = item["Value"]
        lines.append(trim_fields([enum["Name"], b36(bits) if bits else "", ",".join(items)]))
    files["enums.txt"] = "\n".join(lines) + "\n"

    counts = collections.Counter(
        m["MemberType"] for cls in classes for m in cls["Members"]
    )
    meta = [
        f"source={SOURCE_URL}",
        f"dump_sha256={dump_sha256}",
        f"dump_version={dump.get('Version')}",
        f"classes={len(classes)}",
        f"properties={counts['Property']}",
        f"functions={counts['Function']}",
        f"callbacks={counts['Callback']}",
        f"events={counts['Event']}",
        f"enums={len(enums)}",
        f"enum_items={sum(len(e['Items']) for e in enums)}",
        f"types={len(types)}",
        "class_tags=" + ",".join(CLASS_TAGS),
        "member_tags=" + ",".join(MEMBER_TAGS),
        "enum_tags=" + ",".join(ENUM_TAGS),
        "security=" + ",".join(f"{v}:{k}" for k, v in SECURITY_CODES.items()),
    ]
    files["meta.txt"] = "\n".join(meta) + "\n"

    for name, text in files.items():
        if "]]" in text:
            sys.exit(f"{name} contains ']]': cannot embed as a Luau long string as-is")
        (OUT_DIR / name).write_text(text, encoding="utf-8")
    return files, counts


# --------------------------------------------------------------------------
# Verification: decode the generated files back and check them against the
# dump, including the spot-check examples. This decoder is intentionally
# independent of the encoder paths above (it reads only the .txt files).
# --------------------------------------------------------------------------

def decode():
    def read(name):
        return (OUT_DIR / name).read_text(encoding="utf-8")

    types = [line.split(":", 1) for line in read("types.txt").splitlines()]
    types = [tuple(t) for t in types]

    classes = []  # (name, superclass_name_or_None, tag_set)
    raw_classes = [line.split("|") for line in read("classes.txt").splitlines()]
    names = [f[0] for f in raw_classes]
    for f in raw_classes:
        sup = names[unb36(f[1])] if len(f) > 1 and f[1] else None
        bits = unb36(f[2]) if len(f) > 2 else 0
        tags = {t for i, t in enumerate(CLASS_TAGS) if bits & (1 << i)}
        classes.append((f[0], sup, tags))

    def sections(name):
        result = {}
        current = None
        for line in read(name).splitlines():
            if line.startswith("@"):
                current = line[1:]
                result[current] = []
            else:
                result[current].append(line.split("|"))
        return result

    def member_tags(fields, idx):
        bits = unb36(fields[idx]) if len(fields) > idx else 0
        return {t for i, t in enumerate(MEMBER_TAGS) if bits & (1 << i)}

    props = {}
    for cls, rows in sections("properties.txt").items():
        for f in rows:
            props[(cls, f[0])] = {
                "type": types[unb36(f[1])],
                "tags": member_tags(f, 2),
                "security": f[3] if len(f) > 3 else "--",
            }

    funcs = {}
    for cls, rows in sections("functions.txt").items():
        for f in rows:
            funcs[(cls, f[0])] = {
                "returns": [types[unb36(c)] for c in f[1].split(",")],
                "params": f[2] if len(f) > 2 else "",
                "tags": member_tags(f, 3),
                "security": f[4] if len(f) > 4 else "-",
            }

    events = {}
    for cls, rows in sections("events.txt").items():
        for f in rows:
            events[(cls, f[0])] = {
                "params": f[1] if len(f) > 1 else "",
                "tags": member_tags(f, 2),
                "security": f[3] if len(f) > 3 else "-",
            }

    enums = {}
    for line in read("enums.txt").splitlines():
        f = line.split("|")
        items = {}
        prev = -1
        for part in (f[2].split(",") if len(f) > 2 and f[2] else []):
            if "=" in part:
                name, value = part.rsplit("=", 1)
                value = int(value)
            else:
                name, value = part, prev + 1
            items[name] = value
            prev = value
        bits = unb36(f[1]) if len(f) > 1 else 0
        tags = {t for i, t in enumerate(ENUM_TAGS) if bits & (1 << i)}
        enums[f[0]] = {"items": items, "tags": tags}

    return types, classes, props, funcs, events, enums


def verify(dump):
    types, classes, props, funcs, events, enums = decode()
    errors = []

    def expect(cond, msg):
        print(("OK   " if cond else "FAIL ") + msg)
        if not cond:
            errors.append(msg)

    dump_counts = collections.Counter(
        m["MemberType"] for c in dump["Classes"] for m in c["Members"]
    )
    expect(len(classes) == len(dump["Classes"]), f"classes {len(classes)} == dump {len(dump['Classes'])}")
    expect(len(props) == dump_counts["Property"], f"properties {len(props)} == dump {dump_counts['Property']}")
    expect(
        len(funcs) == dump_counts["Function"] + dump_counts["Callback"],
        f"functions+callbacks {len(funcs)} == dump {dump_counts['Function']}+{dump_counts['Callback']}",
    )
    expect(len(events) == dump_counts["Event"], f"events {len(events)} == dump {dump_counts['Event']}")
    expect(len(enums) == len(dump["Enums"]), f"enums {len(enums)} == dump {len(dump['Enums'])}")
    dump_items = sum(len(e["Items"]) for e in dump["Enums"])
    got_items = sum(len(e["items"]) for e in enums.values())
    expect(got_items == dump_items, f"enum items {got_items} == dump {dump_items}")

    # Full round-trip: every dump member/enum/class must decode identically.
    by_name = {c[0]: c for c in classes}
    mismatch = 0
    for cls in dump["Classes"]:
        name, sup, tags = by_name[cls["Name"]]
        want_sup = None if cls["Superclass"] == "<<<ROOT>>>" else cls["Superclass"]
        if sup != want_sup or tags != set(cls.get("Tags") or []):
            mismatch += 1
        for m in cls["Members"]:
            mt = m["MemberType"]
            if mt == "Property":
                got = props.get((cls["Name"], m["Name"]))
                want_type = (m["ValueType"]["Category"], m["ValueType"]["Name"])
                if not got or got["type"] != want_type or got["tags"] != set(m.get("Tags") or []):
                    mismatch += 1
            elif mt in ("Function", "Callback"):
                key = (cls["Name"], ("~" if mt == "Callback" else "") + m["Name"])
                got = funcs.get(key)
                ret = m["ReturnType"]
                want_ret = [(t["Category"], t["Name"]) for t in (ret if isinstance(ret, list) else [ret])]
                if not got or got["returns"] != want_ret or got["tags"] != set(m.get("Tags") or []):
                    mismatch += 1
            elif mt == "Event":
                got = events.get((cls["Name"], m["Name"]))
                if not got or got["tags"] != set(m.get("Tags") or []):
                    mismatch += 1
    for enum in dump["Enums"]:
        got = enums[enum["Name"]]
        if got["items"] != {i["Name"]: i["Value"] for i in enum["Items"]}:
            mismatch += 1
        if got["tags"] != set(enum.get("Tags") or []):
            mismatch += 1
    expect(mismatch == 0, f"full round-trip mismatches: {mismatch}")

    # Spot checks.
    p = props.get(("AccessoryDescription", "Order"))
    expect(p and p["type"] == ("Primitive", "int"), f"AccessoryDescription.Order -> {p}")

    # Part.Mass is inherited: walk Part -> ... -> BasePart.
    chain, cur = [], "Part"
    while cur:
        chain.append(cur)
        cur = by_name[cur][1]
    mass_owner = next((c for c in chain if (c, "Mass") in props), None)
    mass = props.get((mass_owner, "Mass")) if mass_owner else None
    expect(
        mass is not None and "ReadOnly" in mass["tags"],
        f"Part.Mass inherited from {mass_owner}, ReadOnly: {mass}",
    )

    p = props.get(("Instance", "Sandboxed"))
    expect(p and p["type"] == ("Primitive", "bool"), f"Instance.Sandboxed -> {p}")

    bezier = enums.get("EasingStyle", {}).get("items", {}).get("Bezier")
    expect(bezier == 11, f"Enum.EasingStyle.Bezier == {bezier}")

    ab = by_name.get("AnimationBinding")
    print(f"INFO AnimationBinding superclass={ab[1]} tags={sorted(ab[2]) or '[]'}"
          + ("" if "NotCreatable" in ab[2] else "  <-- NOT NotCreatable in this dump"))

    ev = events.get(("AudioAnalyzer", "WiringChanged"))
    expect(ev is not None, f"AudioAnalyzer.WiringChanged -> {ev}")

    if errors:
        sys.exit(f"verification failed: {len(errors)} error(s)")
    print("verification passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", help="local API-Dump.json instead of downloading")
    args = parser.parse_args()

    if args.input:
        raw = pathlib.Path(args.input).read_bytes()
    else:
        print(f"downloading {SOURCE_URL}")
        with urllib.request.urlopen(SOURCE_URL) as resp:
            raw = resp.read()
    dump = json.loads(raw)
    sha = hashlib.sha256(raw).hexdigest()
    print(f"dump {len(raw) / 1024:.1f} KB sha256={sha}")

    files, counts = generate(dump, sha)
    total = 0
    for name in sorted(files):
        size = len(files[name].encode("utf-8"))
        total += size
        print(f"{name:16s} {size / 1024:8.1f} KB")
    print(f"{'TOTAL':16s} {total / 1024:8.1f} KB")
    print(f"classes={len(dump['Classes'])} properties={counts['Property']} "
          f"functions={counts['Function']} callbacks={counts['Callback']} "
          f"events={counts['Event']} enums={len(dump['Enums'])} "
          f"enum_items={sum(len(e['Items']) for e in dump['Enums'])}")
    verify(dump)


if __name__ == "__main__":
    main()
