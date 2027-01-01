#!/usr/bin/env python3
"""Recover the exported-symbol table (name, CRC, export type) from a raw
arm64 Linux 4.9 kernel Image built with CONFIG_MODVERSIONS=y and
CONFIG_RELOCATABLE=y but without kallsyms, and write it in Module.symvers
format.

Why this is needed: a module only loads on a MODVERSIONS kernel when the CRC
of every symbol it imports matches the kernel's. The CRCs also act as an ABI
oracle - if our build tree produces the same CRC for a symbol as the stock
kernel, the types behind that symbol are identical.

Layout assumed (include/asm-generic/vmlinux.lds.h, v4.9):
    __ksymtab, __ksymtab_gpl, [__ksymtab_unused, __ksymtab_unused_gpl,
    __ksymtab_gpl_future], __kcrctab, __kcrctab_gpl, [...], __ksymtab_strings
  struct kernel_symbol { unsigned long value; const char *name; }  (16 bytes)
  kcrctab entry: unsigned long (8 bytes, CRC in low 32 bits, not relocated on arm64)
Because the image is relocatable, the pointers inside __ksymtab are stored in
the .rela table (R_AARCH64_RELATIVE) rather than in place.

usage: python -I ksym_extract.py <Image> <out.symvers> [--check module.ko ...]
"""
import struct
import sys

R_AARCH64_RELATIVE = 0x403
BASE_CANDIDATES = (
    0xFFFFFF8009080000,  # KIMAGE_VADDR (VA_BITS=39) + Amlogic TEXT_OFFSET 0x01080000
    0xFFFFFF8008080000,  # KIMAGE_VADDR (VA_BITS=39) + mainline TEXT_OFFSET 0x00080000
    0xFFFF000009080000,
    0xFFFF000008080000,
)


def elf_sections(data):
    """Minimal ELF64 LE section reader -> {name: bytes}."""
    assert data[:4] == b"\x7fELF" and data[4] == 2 and data[5] == 1
    shoff = struct.unpack_from("<Q", data, 0x28)[0]
    shentsize, shnum, shstrndx = struct.unpack_from("<HHH", data, 0x3A)
    secs = []
    for i in range(shnum):
        off = shoff + i * shentsize
        name, typ, flags, addr, offset, size = struct.unpack_from("<IIQQQQ", data, off)
        secs.append((name, typ, offset, size))
    stroff, strsize = secs[shstrndx][2], secs[shstrndx][3]
    strtab = data[stroff:stroff + strsize]
    out = {}
    for name, typ, offset, size in secs:
        n = strtab[name:strtab.index(b"\0", name)].decode()
        out[n] = b"" if typ == 8 else data[offset:offset + size]  # 8 = NOBITS
    return out


def module_versions(path):
    secs = elf_sections(open(path, "rb").read())
    v = secs.get("__versions", b"")
    res = {}
    for i in range(0, len(v), 64):
        crc = struct.unpack_from("<Q", v, i)[0]
        name = v[i + 8:i + 64].split(b"\0", 1)[0].decode()
        res[name] = crc & 0xFFFFFFFF
    modinfo = secs.get(".modinfo", b"").split(b"\0")
    return res, [m.decode() for m in modinfo if m]


def find_rela_table(d):
    """Locate the longest run of 24-byte Elf64_Rela entries of type RELATIVE."""
    info = struct.pack("<Q", R_AARCH64_RELATIVE)
    n = len(d)
    best = (0, 0)
    pos = d.find(info)
    seen_until = 0
    while pos >= 0:
        start = pos - 8
        if start >= seen_until and start % 8 == 0:
            # extend forward
            cnt = 0
            o = start
            while o + 24 <= n and d[o + 8:o + 16] == info:
                cnt += 1
                o += 24
            if cnt > best[1]:
                best = (start, cnt)
            seen_until = o
        pos = d.find(info, max(pos + 1, seen_until))
    return best


def main():
    img_path, out_path = sys.argv[1], sys.argv[2]
    checks = sys.argv[4:] if len(sys.argv) > 3 and sys.argv[3] == "--check" else []
    d = open(img_path, "rb").read()
    n = len(d)

    rela_off, rela_cnt = find_rela_table(d)
    print(f".rela table at {rela_off:#x}, {rela_cnt} RELATIVE entries")
    assert rela_cnt > 1000, "no relocation table found"
    relocs = {}
    for i in range(rela_cnt):
        r_off, _info, addend = struct.unpack_from("<QQQ", d, rela_off + 24 * i)
        relocs[r_off] = addend
    lo, hi = min(relocs), max(relocs)
    print(f"reloc target range {lo:#x}..{hi:#x}")

    def is_ident_at(o):
        if o <= 0 or o >= n or d[o - 1] != 0:
            return None
        e = d.find(b"\0", o, o + 64)
        if e <= o:
            return None
        s = d[o:e]
        if all(c == 95 or 48 <= c <= 57 or 65 <= c <= 90 or 97 <= c <= 122 for c in s):
            return s
        return None

    # A ksymtab entry is {value, name}; its name pointer is a relocation whose
    # addend lands on a NUL-delimited C identifier. Pick the base for which the
    # most such "name slots" exist, then take the densest contiguous cluster.
    best_base, best_slots = None, None
    for base in BASE_CANDIDATES:
        if not (base <= lo and hi < base + n + (64 << 20)):
            continue
        slots = sorted(off - 8 for off, addend in relocs.items()
                       if is_ident_at(addend - base) is not None)
        print(f"base {base:#x}: {len(slots)} name slots")
        if best_slots is None or len(slots) > len(best_slots):
            best_base, best_slots = base, slots
    base = best_base
    assert best_slots, "could not resolve any ksymtab-like entries"

    runs, cur = [], [best_slots[0]]
    for s in best_slots[1:]:
        if s - cur[-1] <= 16:
            cur.append(s)
        else:
            runs.append(cur)
            cur = [s]
    runs.append(cur)
    run = max(runs, key=len)
    start_v, end_v = run[0], run[-1] + 16
    count = (end_v - start_v) // 16
    print(f"ksymtab: v={start_v:#x}..{end_v:#x} file={start_v - base:#x}..{end_v - base:#x} ({count} entries)")

    names = []
    for off in range(start_v, end_v, 16):
        s = is_ident_at(relocs[off + 8] - base)
        assert s is not None, f"hole in ksymtab at {off:#x}"
        names.append((s.decode(), relocs.get(off, 0)))
    sections = [[]]
    prev = None
    for nm, val in names:
        if prev is not None and nm < prev:
            sections.append([])
        sections[-1].append((nm, val))
        prev = nm
    print("ksymtab sections (sizes):", [len(s) for s in sections])

    # kcrctab follows the last ksymtab section. With CONFIG_RANDOMIZE_BASE the
    # arm64 kernel defines ARCH_RELOCATES_KCRCTAB: each CRC is emitted as an
    # R_AARCH64_RELATIVE relocation whose addend is the CRC, and the slot in
    # the image itself is zero. Without it the CRC is stored in place.
    crc_off = end_v - base
    in_place = [struct.unpack_from("<Q", d, crc_off + 8 * i)[0] for i in range(count)]
    via_rela = [relocs.get(end_v + 8 * i) for i in range(count)]
    n_rela = sum(1 for c in via_rela if c is not None)
    print(f"kcrctab at file {crc_off:#x}: {n_rela}/{count} slots relocated, "
          f"{sum(1 for c in in_place if c)} non-zero in place")
    crcs = [r if r is not None else p for r, p in zip(via_rela, in_place)]
    hi_nonzero = sum(1 for c in crcs if c >> 32)
    print(f"entries with nonzero high dword: {hi_nonzero}")
    table = {nm: crc & 0xFFFFFFFF for (nm, _val), crc in zip(names, crcs)}
    print("module_layout crc:", hex(table.get("module_layout", 0)))

    ok_all = True
    for ko in checks:
        vers, modinfo = module_versions(ko)
        bad = [(k, v, table.get(k)) for k, v in vers.items() if table.get(k) != v]
        print(f"check {ko}: {len(vers)} imported symbols, {len(bad)} mismatches")
        print("   ", [m for m in modinfo if m.startswith("vermagic=")])
        for k, v, t in bad[:10]:
            print(f"    MISMATCH {k}: module={v:#x} image={t if t is None else hex(t)}")
        ok_all = ok_all and not bad

    all_types = ["EXPORT_SYMBOL", "EXPORT_SYMBOL_GPL", "EXPORT_UNUSED_SYMBOL",
                 "EXPORT_UNUSED_SYMBOL_GPL", "EXPORT_SYMBOL_GPL_FUTURE"]
    if len(sections) == 3:
        types = ["EXPORT_SYMBOL", "EXPORT_SYMBOL_GPL", "EXPORT_SYMBOL_GPL_FUTURE"]
    else:
        types = all_types[:len(sections)]
    with open(out_path, "w", newline="\n") as f:
        for sec, typ in zip(sections, types):
            for nm, _val in sec:
                f.write(f"0x{table[nm]:08x}\t{nm}\tvmlinux\t{typ}\n")
    print(f"wrote {out_path}: {count} symbols; cross-check {'OK' if ok_all else 'FAILED'}")


if __name__ == "__main__":
    main()
