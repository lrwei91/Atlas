// Darwin's public getattrlistbulk API returns a fresh directory and all child
// identities in the same pass. The JS caller falls back for unsupported mounts.
#include <node_api.h>
#include <sys/attr.h>
#include <sys/vnode.h>
#include <sys/types.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static napi_value snapshot(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1, length;
    char path[PATH_MAX];
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_string_utf8(env, arg, NULL, 0, &length) != napi_ok ||
        length >= sizeof(path) ||
        napi_get_value_string_utf8(env, arg, path, sizeof(path), &length) != napi_ok ||
        strlen(path) != length) goto unsupported;

    int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) goto unsupported;
    struct attrlist attrs = {
        .bitmapcount = ATTR_BIT_MAP_COUNT,
        .commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_DEVID |
                      ATTR_CMN_OBJTYPE | ATTR_CMN_MODTIME | ATTR_CMN_CHGTIME | ATTR_CMN_FILEID,
        .fileattr = ATTR_FILE_DATALENGTH
    };
    unsigned char chunk[32768] = {0};
    unsigned char *data = NULL;
    size_t used = 0, capacity = 0;
    int count;
    for (;;) {
        count = getattrlistbulk(fd, &attrs, chunk, sizeof(chunk), FSOPT_PACK_INVAL_ATTRS);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) break;
        size_t end = 0;
        for (int i = 0; i < count; i++) {
            uint32_t size;
            if (sizeof(chunk) - end < sizeof(size)) goto fail;
            memcpy(&size, chunk + end, sizeof(size));
            if (size < sizeof(size) || size > sizeof(chunk) - end) goto fail;
            end += size;
        }
        if (used + end > 16 * 1024 * 1024) goto fail;
        if (capacity < used + end) {
            capacity = capacity ? capacity * 2 : sizeof(chunk);
            void *next = realloc(data, capacity);
            if (!next) goto fail;
            data = next;
        }
        memcpy(data + used, chunk, end);
        used += end;
    }
    if (count < 0 || napi_create_buffer_copy(env, used, data, NULL, &result) != napi_ok) goto fail;
    free(data);
    close(fd);
    return result;
fail:
    free(data);
    close(fd);
unsupported:
    napi_get_null(env, &result);
    return result;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_value fn;
    if (napi_create_function(env, "snapshot", NAPI_AUTO_LENGTH, snapshot, NULL, &fn) != napi_ok) return NULL;
    return fn;
}
NAPI_MODULE(search_dir, init)
