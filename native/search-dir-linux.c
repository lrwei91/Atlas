// One crossing into Node per directory. File identities are always fetched
// from the kernel, even when names and the parent directory mtime are stable.
#define _GNU_SOURCE
#define _FILE_OFFSET_BITS 64
#include <node_api.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

static napi_value snapshot(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1, length;
    char path[PATH_MAX];
    unsigned char *data = NULL;
    DIR *dir = NULL;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
        napi_get_value_string_utf8(env, arg, NULL, 0, &length) != napi_ok || length >= sizeof(path) ||
        napi_get_value_string_utf8(env, arg, path, sizeof(path), &length) != napi_ok ||
        strlen(path) != length) goto fail;
    int fd = open(path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) goto fail;
    dir = fdopendir(fd);
    if (!dir) { close(fd); goto fail; }
    size_t used = 0, capacity = 0;
    for (;;) {
        errno = 0;
        struct dirent *de = readdir(dir);
        if (!de) { if (errno) goto fail; break; }
        if (de->d_name[0] == '.') continue;
        size_t n = strlen(de->d_name);
        int markdown = n >= 3 && !strcasecmp(de->d_name + n - 3, ".md");
        int directory = de->d_type == DT_DIR;
        struct stat st;
        if (!directory) {
            if (de->d_type != DT_UNKNOWN && (de->d_type != DT_REG || !markdown)) continue;
            if (fstatat(fd, de->d_name, &st, AT_SYMLINK_NOFOLLOW)) {
                if (errno == ENOENT) continue;
                goto fail;
            }
            directory = S_ISDIR(st.st_mode);
            if (!directory && (!S_ISREG(st.st_mode) || !markdown)) continue;
        }
        // Header: uint16 name length, byte directory flag, optional five Float64 fields.
        size_t needed = used + 3 + (directory ? 0 : 40) + n;
        if (needed > 16 * 1024 * 1024 || n > UINT16_MAX) goto fail;
        if (needed > capacity) {
            capacity = capacity ? capacity * 2 : 32768;
            if (capacity < needed) capacity = needed;
            void *next = realloc(data, capacity);
            if (!next) goto fail;
            data = next;
        }
        uint16_t name_size = (uint16_t)n;
        memcpy(data + used, &name_size, 2);
        data[used + 2] = directory;
        used += 3;
        if (!directory) {
            double fields[] = {(double)st.st_dev, (double)st.st_ino, (double)st.st_size,
                st.st_mtim.tv_sec * 1000.0 + st.st_mtim.tv_nsec / 1e6,
                st.st_ctim.tv_sec * 1000.0 + st.st_ctim.tv_nsec / 1e6};
            memcpy(data + used, fields, sizeof(fields));
            used += sizeof(fields);
        }
        memcpy(data + used, de->d_name, n);
        used += n;
    }
    if (napi_create_buffer_copy(env, used, data, NULL, &result) != napi_ok) goto fail;
    free(data);
    closedir(dir);
    return result;
fail:
    free(data);
    if (dir) closedir(dir);
    napi_get_null(env, &result);
    return result;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_value fn;
    if (napi_create_function(env, "snapshot", NAPI_AUTO_LENGTH, snapshot, NULL, &fn) != napi_ok) return NULL;
    return fn;
}
NAPI_MODULE(search_dir, init)
