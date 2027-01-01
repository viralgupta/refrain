#!/usr/bin/env python3
"""Extract kernel / ramdisk / second (dtb) from an Android boot image and
decompress the kernel if needed.

usage: python -I bootimg_extract.py <boot.img> <outdir>
"""
import gzip
import os
import struct
import sys
import zlib


def main():
    src, outdir = sys.argv[1], sys.argv[2]
    os.makedirs(outdir, exist_ok=True)
    d = open(src, "rb").read()
    if d[:8] != b"ANDROID!":
        print("not an Android boot image; magic:", d[:16])
        sys.exit(1)
    ks, ka, rs, ra, ss, sa, ta, ps = struct.unpack("<8I", d[8:40])
    hv, osv = struct.unpack("<2I", d[40:48])
    print(f"kernel_size={ks} kernel_addr={ka:#x}")
    print(f"ramdisk_size={rs} ramdisk_addr={ra:#x}")
    print(f"second_size={ss} second_addr={sa:#x}")
    print(f"tags_addr={ta:#x} page_size={ps} header_version={hv} os_version={osv:#x}")
    print("name:", d[48:64].rstrip(b"\0"))
    print("cmdline:", d[64:64 + 512].rstrip(b"\0"))

    def pages(n):
        return (n + ps - 1) // ps

    off = ps
    kernel = d[off:off + ks]
    off += pages(ks) * ps
    ramdisk = d[off:off + rs]
    off += pages(rs) * ps
    second = d[off:off + ss]
    off += pages(ss) * ps
    print("end of payload offset:", off, "of", len(d))

    open(os.path.join(outdir, "kernel.raw"), "wb").write(kernel)
    if rs:
        open(os.path.join(outdir, "ramdisk.raw"), "wb").write(ramdisk)
    if ss:
        open(os.path.join(outdir, "second.raw"), "wb").write(second)
    print("kernel head:", kernel[:32].hex())
    print("second head:", second[:16].hex() if ss else None)

    image = None
    if kernel[:2] == b"\x1f\x8b":
        print("kernel is gzip")
        # there may be trailing data (appended dtb); use decompressobj
        z = zlib.decompressobj(16 + zlib.MAX_WBITS)
        image = z.decompress(kernel)
        print("gzip trailing bytes:", len(z.unused_data))
        if z.unused_data:
            open(os.path.join(outdir, "kernel.trailer"), "wb").write(z.unused_data)
    elif kernel[:4] == b"\x02\x21\x4c\x18":
        print("kernel is lz4 legacy - not handled here")
    elif kernel[0x38:0x3c] == b"ARM\x64":
        print("kernel is a raw arm64 Image")
        image = kernel
    else:
        print("unknown kernel compression")
    if image is not None:
        open(os.path.join(outdir, "Image"), "wb").write(image)
        print("Image size:", len(image), "magic@0x38:", image[0x38:0x3c])
        text_offset, image_size, flags = struct.unpack("<3Q", image[8:32])
        print(f"text_offset={text_offset:#x} image_size={image_size:#x} flags={flags:#x}")
        # linux banner
        i = image.find(b"Linux version ")
        if i >= 0:
            print("banner:", image[i:i + 200].split(b"\n")[0])


if __name__ == "__main__":
    main()
