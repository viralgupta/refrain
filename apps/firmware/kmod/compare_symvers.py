#!/usr/bin/env python3
"""Compare two Module.symvers files (ours vs the stock kernel's).

usage: compare_symvers.py <built Module.symvers> <stock Module.symvers>

Exit status is always 0; this is a report. verify_modules.py is the gate.
"""
import sys


def load(path):
    table = {}
    with open(path) as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 4:
                continue
            crc, name, owner, kind = parts[0], parts[1], parts[2], parts[3]
            table[name] = (int(crc, 16), owner, kind)
    return table


def main():
    built, stock = load(sys.argv[1]), load(sys.argv[2])
    built_vmlinux = {k: v for k, v in built.items() if v[1] == "vmlinux"}
    common = sorted(set(built_vmlinux) & set(stock))
    same = [s for s in common if built_vmlinux[s][0] == stock[s][0]]
    diff = [s for s in common if built_vmlinux[s][0] != stock[s][0]]
    only_stock = sorted(set(stock) - set(built_vmlinux))
    only_built = sorted(set(built_vmlinux) - set(stock))
    kind_diff = [s for s in common if built_vmlinux[s][2] != stock[s][2]]

    print(f"stock kernel exports      : {len(stock)}")
    print(f"our tree (vmlinux) exports: {len(built_vmlinux)}")
    print(f"in both                   : {len(common)}")
    print(f"  identical CRC           : {len(same)}")
    print(f"  different CRC           : {len(diff)}")
    print(f"  different export type   : {len(kind_diff)}")
    print(f"only in stock             : {len(only_stock)}")
    print(f"only in our tree          : {len(only_built)}")
    for label, items in (("different CRC", diff), ("only in stock", only_stock),
                         ("only in our tree", only_built)):
        if items:
            print(f"\n{label} ({len(items)}), first 40:")
            for s in items[:40]:
                b = built_vmlinux.get(s)
                t = stock.get(s)
                print(f"  {s:40s} ours={hex(b[0]) if b else '-':>10s} stock={hex(t[0]) if t else '-':>10s}")


if __name__ == "__main__":
    main()
