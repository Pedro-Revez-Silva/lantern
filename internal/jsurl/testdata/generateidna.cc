#include <ada/ada_idna.h>
#include <ada/ada_version.h>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <string_view>
#include <unicode/uchar.h>

namespace ada::idna {
extern const uint32_t* dir_start;
extern const uint32_t* dir_final;
extern const uint8_t* dir_value;
extern const uint32_t* combining_ranges;
}

static int properties(char32_t rune, size_t& dir, size_t& mark) {
    constexpr size_t directions = 1449, markRanges = 290;
    while (dir < directions && ada::idna::dir_final[dir] < rune) ++dir;
    while (mark < markRanges && ada::idna::combining_ranges[2 * mark + 1] < rune) ++mark;
    int bidi;
    switch (dir < directions && ada::idna::dir_start[dir] <= rune ? ada::idna::dir_value[dir] : 0) {
        case 6: bidi = 0; break;
        case 7:
        case 9: bidi = 1; break;
        case 10: bidi = 2; break;
        case 5: bidi = 3; break;
        case 8: bidi = 4; break;
        case 1:
        case 2:
        case 3:
        case 4:
        case 11: bidi = 5; break;
        default: bidi = 6; break;
    }
    const int join = u_getIntPropertyValue(rune, UCHAR_JOINING_TYPE);
    const bool startsWithMark = mark < markRanges && ada::idna::combining_ranges[2 * mark] <= rune;
    return bidi | (join << 3) | (startsWithMark << 6) | ((u_getCombiningClass(rune) == 9) << 7);
}

int main() {
    UVersionInfo version;
    u_getUnicodeVersion(version);
    if (std::string_view(ADA_VERSION) != "4.0.0" || version[0] != 17 || version[1] != 0) return 1;
    std::u32string mapped;
    if (!ada::idna::map(U"a", mapped)) return 1;
    size_t dir = 0, mark = 0;
    int firstProperty = 0, lastProperty = properties(0, dir, mark);
    for (char32_t rune = 0; rune <= 0x10ffff; ++rune) {
        const int current = properties(rune, dir, mark);
        if (current != lastProperty) {
            std::printf("p\t%x\t%x\t%x\n", firstProperty, unsigned(rune - 1), lastProperty);
            firstProperty = rune;
            lastProperty = current;
        }
    }
    std::printf("p\t%x\t10ffff\t%x\n", firstProperty, lastProperty);

    int firstDisallowed = -1;
    for (char32_t rune = 128; rune <= 0x110000; ++rune) {
        const bool sentinel = rune == 0x110000;
        const std::u32string_view input(&rune, 1);
        if (!sentinel && !ada::idna::map(input, mapped)) {
            if (firstDisallowed < 0) firstDisallowed = rune;
            continue;
        }
        if (firstDisallowed >= 0) {
            std::printf("d\t%x\t%x\n", firstDisallowed, unsigned(rune - 1));
            firstDisallowed = -1;
        }
        if (!sentinel && input != mapped) {
            char utf8[128];
            const size_t length = ada::idna::utf32_to_utf8(mapped.data(), mapped.size(), utf8);
            std::printf("m\t%x\t", unsigned(rune));
            for (size_t i = 0; i < length; ++i) std::printf("%02x", (unsigned char)utf8[i]);
            std::printf("\n");
        }
    }
}
