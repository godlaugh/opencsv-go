//go:build ignore

#include <stdint.h>
#include <stdio.h>
#include <sys/attr.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    struct attrlist request = { .bitmapcount = ATTR_BIT_MAP_COUNT,
        .volattr = ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES };
    struct { uint32_t length; vol_capabilities_attr_t value; } result = {0};
    if (getattrlist(argv[1], &request, &result, sizeof(result), 0) != 0) {
        perror("getattrlist");
        return 1;
    }
    if (result.length != sizeof(result)) return 3;
    printf("{\"format\":%u,\"formatValid\":%u,\"interfaces\":%u,\"interfacesValid\":%u}\n",
        result.value.capabilities[VOL_CAPABILITIES_FORMAT], result.value.valid[VOL_CAPABILITIES_FORMAT],
        result.value.capabilities[VOL_CAPABILITIES_INTERFACES], result.value.valid[VOL_CAPABILITIES_INTERFACES]);
    return 0;
}
