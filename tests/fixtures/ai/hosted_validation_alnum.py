"""Generate the Worker quote matcher table from the hosted Python 3.13 Unicode data."""
from itertools import groupby
from operator import itemgetter
from unicodedata import unidata_version


def _base36(num):
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    result = ""
    while num:
        num, digit = divmod(num, 36)
        result = digits[digit] + result
    return result or "0"


def encode_alnum_ranges():
    if unidata_version != "15.1.0":
        raise ValueError(f"expected Unicode 15.1.0, got {unidata_version}")
    points = (cp for cp in range(0x110000) if chr(cp).isalnum())
    prev = -1
    data = []
    for _, indices in groupby(enumerate(points), key=lambda q: q[1] - q[0]):
        cps = [*map(itemgetter(1), indices)]
        start, stop = cps[0], cps[-1]
        # gap from previous range and inclusive range width
        data.extend((_base36(start - prev - 1), _base36(stop - start)))
        prev = stop
    return " ".join(data)


if __name__ == "__main__":
    print(encode_alnum_ranges())
