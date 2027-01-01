#!/usr/bin/env python3
"""Gate: refuse modules that would not load cleanly on the stock kernel.

For every symbol a module imports:
  * it must be exported by the stock kernel (or by another module in the set),
  * the CRC recorded in the module's __versions must equal the stock CRC
    (otherwise the kernel rejects the module), and
  * the CRC our own build tree computed for that symbol must ALSO equal the
    stock CRC. This is the real safety check: equal CRCs mean the C types
    behind the symbol are identical in our tree and in the running kernel,
    so struct layouts the module was compiled against are the right ones.

usage: verify_modules.py <stock Module.symvers> <built Module.symvers> <a.ko> [b.ko ...]
Exits 1 if any module fails.
"""
import struct
import sys

EXPECTED_VERMAGIC_TAIL = "SMP preempt mod_unload modversions aarch64"


def load_symvers(path):
    table = {}
    with open(path) as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) >= 4:
                table[parts[1]] = (int(parts[0], 16), parts[2], parts[3])
    return table


def elf_sections(data):
    assert data[:4] == b"\x7fELF" and data[4] == 2 and data[5] == 1, "not ELF64 LE"
    shoff = struct.unpack_from("<Q", data, 0x28)[0]
    shentsize, shnum, shstrndx = struct.unpack_from("<HHH", data, 0x3A)
    secs = []
    for i in range(shnum):
        name, typ, _flags, _addr, offset, size = struct.unpack_from("<IIQQQQ", data, shoff + i * shentsize)
        secs.append((name, typ, offset, size))
    stroff, strsize = secs[shstrndx][2], secs[shstrndx][3]
    strtab = data[stroff:stroff + strsize]
    out = {}
    for name, typ, offset, size in secs:
        n = strtab[name:strtab.index(b"\0", name)].decode()
        out[n] = b"" if typ == 8 else data[offset:offset + size]
    return out


def module_info(path):
    secs = elf_sections(open(path, "rb").read())
    versions = {}
    v = secs.get("__versions", b"")
    for i in range(0, len(v), 64):
        crc = struct.unpack_from("<Q", v, i)[0] & 0xFFFFFFFF
        name = v[i + 8:i + 64].split(b"\0", 1)[0].decode()
        versions[name] = crc
    modinfo = dict(
        m.decode().split("=", 1) for m in secs.get(".modinfo", b"").split(b"\0") if b"=" in m
    )
    return versions, modinfo


def main():
    stock = load_symvers(sys.argv[1])
    built = load_symvers(sys.argv[2])
    paths = sys.argv[3:]
    failed = False
    for path in paths:
        versions, modinfo = module_info(path)
        vermagic = modinfo.get("vermagic", "")
        tail = vermagic.split(" ", 1)[1] if " " in vermagic else ""
        problems = []
        if tail != EXPECTED_VERMAGIC_TAIL:
            problems.append(f"vermagic tail {tail!r} != {EXPECTED_VERMAGIC_TAIL!r}")
        if not versions:
            problems.append("module has no __versions section (built without MODVERSIONS?)")
        from_kernel = from_sibling = 0
        for sym, crc in sorted(versions.items()):
            if sym in stock:
                from_kernel += 1
                s_crc = stock[sym][0]
                if crc != s_crc:
                    problems.append(f"{sym}: module records {crc:#010x}, stock kernel has {s_crc:#010x}")
                b = built.get(sym)
                if b is None:
                    problems.append(f"{sym}: not exported by our build tree, cannot confirm its ABI")
                elif b[0] != s_crc:
                    problems.append(
                        f"{sym}: ABI differs - our tree {b[0]:#010x} vs stock {s_crc:#010x}"
                    )
            else:
                # must come from one of the sibling modules (e.g. gserial_* from u_serial)
                from_sibling += 1
        siblings_export = set()
        # sibling exports are whatever is not in stock; make sure something provides them
        for other in paths:
            if other == path:
                continue
            secs = elf_sections(open(other, "rb").read())
            strs = secs.get("__ksymtab_strings", b"")
            siblings_export.update(s.decode() for s in strs.split(b"\0") if s)
        for sym in versions:
            if sym not in stock and sym not in siblings_export:
                problems.append(f"{sym}: exported neither by the stock kernel nor by a sibling module")

        status = "FAIL" if problems else "OK"
        print(f"[{status}] {path}")
        print(f"       vermagic: {vermagic}")
        print(f"       depends : {modinfo.get('depends', '')!r}")
        print(f"       imports : {from_kernel} from stock kernel (all CRCs checked), {from_sibling} from sibling modules")
        for p in problems:
            print(f"       - {p}")
        failed = failed or bool(problems)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
