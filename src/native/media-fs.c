/*
 * Internal Linux-only reviewed lifecycle effects.
 *   move-v1:  no-clobber rename. No copy, unlink, mkdir or repair fallback.
 *   purge-v1: removal of one exactly verified private recovery entry through a
 *             fresh private hold (see purge_main). Nothing is unlinked before
 *             what actually arrived in the hold is verified; anything else
 *             stays in the hold. No truncation, copy, overwrite or retry.
 */
#define _GNU_SOURCE
#define _FILE_OFFSET_BITS 64
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/openat2.h>
#include <poll.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#define CONTRACT "lantern.media-move"
#define ROOT_FLAGS (RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)
#define PARENT_FLAGS (ROOT_FLAGS | RESOLVE_BENEATH | RESOLVE_NO_XDEV)

struct expected {
    uintmax_t device, inode, size, links;
    __int128 mtime;
};

static int finish(const char *outcome, const char *reason, bool attempted) {
    printf("{\"contract\":\"" CONTRACT "\",\"version\":1,\"stage\":\"done\","
           "\"outcome\":\"%s\",\"reason\":\"%s\",\"attempted\":%s}\n",
           outcome, reason, attempted ? "true" : "false");
    return fflush(stdout) == 0 ? 0 : 1;
}

static bool decimal(const char *s, bool negative, __int128 *out) {
    bool minus = negative && *s == '-';
    if (minus) s++;
    size_t n = strlen(s);
    if (!n || n > 24) return false;
    __int128 v = 0;
    for (size_t i = 0; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') return false;
        v = v * 10 + (s[i] - '0');
    }
    *out = minus ? -v : v;
    return true;
}

static bool number(const char *s, uintmax_t *out) {
    __int128 v;
    if (!decimal(s, false, &v) || v > UINTMAX_MAX) return false;
    *out = (uintmax_t)v;
    return true;
}

static bool relative_path(const char *s) {
    size_t n = strlen(s);
    if (!n || n > 4095 || s[0] == '/' || s[n - 1] == '/' || strchr(s, '\\'))
        return false;
    const char *p = s;
    while (*p) {
        const char *end = strchr(p, '/');
        size_t len = end ? (size_t)(end - p) : strlen(p);
        if (!len || (len == 1 && p[0] == '.') ||
            (len == 2 && p[0] == '.' && p[1] == '.')) return false;
        p += len;
        if (*p) p++;
    }
    return true;
}

static int secure_open(int fd, const char *path, unsigned long flags,
                       unsigned long resolve) {
    struct open_how how = {.flags = flags | O_CLOEXEC, .resolve = resolve};
    return (int)syscall(SYS_openat2, fd, path, &how, sizeof(how));
}

static int root_open(const char *path, uintmax_t device, uintmax_t inode) {
    if (*path != '/' || strlen(path) > 4095) { errno = EINVAL; return -1; }
    int fd = secure_open(AT_FDCWD, path, O_RDONLY | O_DIRECTORY, ROOT_FLAGS);
    if (fd < 0) return -1;
    struct stat s;
    if (fstat(fd, &s) || (uintmax_t)s.st_dev != device ||
        (uintmax_t)s.st_ino != inode) {
        close(fd);
        errno = ESTALE;
        return -1;
    }
    return fd;
}

static int parent_open(int root, const char *path, char **name) {
    char *slash = strrchr((char *)path, '/');
    char parent[4096];
    if (slash) {
        size_t len = (size_t)(slash - path);
        memcpy(parent, path, len);
        parent[len] = 0;
        *name = slash + 1;
    } else {
        strcpy(parent, ".");
        *name = (char *)path;
    }
    return secure_open(root, parent, O_RDONLY | O_DIRECTORY, PARENT_FLAGS);
}

static bool matches(const struct stat *s, const struct expected *e) {
    __int128 mtime = (__int128)s->st_mtim.tv_sec * 1000000000 + s->st_mtim.tv_nsec;
    return S_ISREG(s->st_mode) && (uintmax_t)s->st_dev == e->device &&
           (uintmax_t)s->st_ino == e->inode && (uintmax_t)s->st_size == e->size &&
           (uintmax_t)s->st_nlink == e->links && mtime == e->mtime;
}

static bool named_matches(int parent, const char *name, const struct expected *e) {
    struct stat s;
    return !fstatat(parent, name, &s, AT_SYMLINK_NOFOLLOW) && matches(&s, e);
}

static bool mount_id(int fd, uint64_t *id) {
    struct statx value;
    if (statx(fd, "", AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW, STATX_MNT_ID, &value) ||
        !(value.stx_mask & STATX_MNT_ID)) return false;
    *id = value.stx_mnt_id;
    return true;
}

static bool same_directory(int a, int b) {
    struct stat x, y;
    uint64_t am, bm;
    return !fstat(a, &x) && !fstat(b, &y) && x.st_dev == y.st_dev && x.st_ino == y.st_ino &&
           mount_id(a, &am) && mount_id(b, &bm) && am == bm;
}

static bool namespace_matches(const char *root, uintmax_t device, uintmax_t inode,
                              const char *path, int original_parent) {
    int fd = root_open(root, device, inode);
    if (fd < 0) return false;
    char *name;
    int parent = parent_open(fd, path, &name);
    bool same = parent >= 0 && same_directory(parent, original_parent);
    if (parent >= 0) close(parent);
    close(fd);
    return same;
}

static const char *reason_for_errno(int err) {
    switch (err) {
    case ENOSYS: case EOPNOTSUPP: case EINVAL: return "unsupported";
    case EEXIST: case ENOTEMPTY: return "occupied";
    case EXDEV: return "cross-device-or-mount";
    default: return "io";
    }
}

static bool go(void) {
    char buf[3];
    size_t n = 0;
    while (n < sizeof(buf)) {
        struct pollfd p = {.fd = STDIN_FILENO, .events = POLLIN};
        int ready;
        do { ready = poll(&p, 1, 10000); } while (ready < 0 && errno == EINTR);
        if (ready <= 0) return false;
        ssize_t got;
        do { got = read(STDIN_FILENO, buf + n, sizeof(buf) - n); }
        while (got < 0 && errno == EINTR);
        if (got <= 0) return false;
        n += (size_t)got;
    }
    return !memcmp(buf, "go\n", sizeof(buf));
}

/* ------------------------------------------------------------------------ */
/* purge-v1
 *
 * argv: purge-v1 <root> <root-dev> <root-ino> <item-relative> <slot> <hold>
 *                <dev> <ino> <size> <mtime-ns> <links>
 *
 * Linux has no "unlink this inode" primitive: unlinkat(2) removes a name, has
 * no expected-inode argument (its only flag is AT_REMOVEDIR), and holding an
 * O_PATH descriptor does not make a later name removal conditional on it.
 * This helper therefore:
 *   1. verifies the private root, the private item directory and the entry's
 *      exact identity (device, inode, size, mtime, link count) by descriptor;
 *   2. after "go", creates a fresh, empty 0700 hold directory inside the item
 *      directory and moves the entry NAME into it with RENAME_NOREPLACE;
 *   3. verifies that what actually arrived in the hold is the same inode as
 *      the descriptor from step 1, with unchanged identity, and that nothing
 *      re-occupied the entry name;
 *   4. only then unlinks that single hold name, checks the descriptor's link
 *      count dropped by exactly one, removes the now-empty hold directory and
 *      syncs both directories.
 * Anything unexpected that arrived in the hold (for example a racing rename of
 * the entry name) is never removed: the outcome is "held" and it stays there.
 *
 * Boundary: the hold is created by this process, mode 0700, inside 0700
 * private storage owned by this user, while the caller's library journal
 * flock is inherited as fd 3 for this helper's whole lifetime. Between steps
 * 3 and 4 only a process running as this user or root could replace the
 * hold's single name; that is outside the guarantee. Removing a name does not
 * prove space was reclaimed: open descriptors can keep the inode alive.
 */
#define PURGE_CONTRACT "lantern.media-purge"

static int purge_finish(const char *outcome, const char *reason, bool attempted) {
    printf("{\"contract\":\"" PURGE_CONTRACT "\",\"version\":1,\"stage\":\"done\","
           "\"outcome\":\"%s\",\"reason\":\"%s\",\"attempted\":%s}\n",
           outcome, reason, attempted ? "true" : "false");
    return fflush(stdout) == 0 ? 0 : 1;
}

/* main | alias-N | side-N with N in 0..31, exactly as the journal names slots. */
static bool slot_name(const char *s) {
    if (!strcmp(s, "main")) return true;
    const char *n = !strncmp(s, "alias-", 6) ? s + 6 : !strncmp(s, "side-", 5) ? s + 5 : NULL;
    if (!n || !*n || strlen(n) > 2 || (strlen(n) == 2 && n[0] == '0')) return false;
    for (const char *p = n; *p; p++)
        if (*p < '0' || *p > '9') return false;
    return atoi(n) <= 31;
}

static bool hold_name(const char *s) {
    size_t n = strlen(s);
    if (n <= 6 || n > 86 || strncmp(s, ".hold-", 6)) return false;
    for (size_t i = 6; i < n; i++)
        if (!((s[i] >= 'a' && s[i] <= 'z') || (s[i] >= '0' && s[i] <= '9') || s[i] == '-'))
            return false;
    return true;
}

static bool same_inode(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static bool private_directory(int fd) {
    struct stat s;
    return !fstat(fd, &s) && S_ISDIR(s.st_mode) && !(s.st_mode & 077) && s.st_uid == geteuid();
}

/* rel, resolved beneath a freshly verified root without symlinks or mount
 * crossings, is still exactly the directory we hold. */
static bool directory_matches(const char *root, uintmax_t device, uintmax_t inode,
                              const char *rel, int held) {
    int fd = root_open(root, device, inode);
    if (fd < 0) return false;
    int dir = secure_open(fd, rel, O_RDONLY | O_DIRECTORY, PARENT_FLAGS);
    bool same = dir >= 0 && same_directory(dir, held);
    if (dir >= 0) close(dir);
    close(fd);
    return same;
}

static bool child_is(int parent, const char *name, int held) {
    struct stat a, b;
    return !fstatat(parent, name, &a, AT_SYMLINK_NOFOLLOW) && !fstat(held, &b) &&
           a.st_dev == b.st_dev && a.st_ino == b.st_ino;
}

static bool absent(int parent, const char *name) {
    struct stat s;
    return fstatat(parent, name, &s, AT_SYMLINK_NOFOLLOW) && errno == ENOENT;
}

/* Directory link counts are not portable (btrfs reports 1): read entries. */
static bool empty_directory(int fd) {
    int copy = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (copy < 0) return false;
    DIR *d = fdopendir(copy);
    if (!d) {
        close(copy);
        return false;
    }
    bool empty = true;
    struct dirent *entry;
    errno = 0;
    while ((entry = readdir(d)))
        if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) {
            empty = false;
            break;
        }
    if (errno) empty = false;
    closedir(d);
    return empty;
}

static int purge_main(int argc, char **argv) {
    struct expected e;
    uintmax_t rd, ri;
    if (argc != 13 || !relative_path(argv[5]) || !slot_name(argv[6]) || !hold_name(argv[7]) ||
        !number(argv[3], &rd) || !number(argv[4], &ri) || !number(argv[8], &e.device) ||
        !number(argv[9], &e.inode) || !number(argv[10], &e.size) ||
        !decimal(argv[11], true, &e.mtime) || !number(argv[12], &e.links) || !e.links ||
        e.links > 65535)
        return purge_finish("refused", "invalid-plan", false);
    const char *slot = argv[6], *hold = argv[7];

    int root = root_open(argv[2], rd, ri);
    if (root < 0) return purge_finish("refused", reason_for_errno(errno), false);
    if (!private_directory(root)) return purge_finish("refused", "unsafe-storage", false);
    int item = secure_open(root, argv[5], O_RDONLY | O_DIRECTORY, PARENT_FLAGS);
    if (item < 0) return purge_finish("refused", reason_for_errno(errno), false);
    uint64_t root_mount, item_mount;
    if (!mount_id(root, &root_mount) || !mount_id(item, &item_mount))
        return purge_finish("refused", "unsupported", false);
    struct stat rs, is;
    if (fstat(root, &rs) || fstat(item, &is) || rs.st_dev != is.st_dev ||
        root_mount != item_mount || (uintmax_t)is.st_dev != e.device)
        return purge_finish("refused", "cross-device-or-mount", false);
    if (!private_directory(item)) return purge_finish("refused", "unsafe-storage", false);
    int source = openat(item, slot, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    struct stat s;
    if (source < 0 || fstat(source, &s) || !matches(&s, &e) || !named_matches(item, slot, &e))
        return purge_finish("refused", "source-changed", false);
    if (!absent(item, hold)) return purge_finish("refused", "occupied", false);

    puts("{\"contract\":\"" PURGE_CONTRACT "\",\"version\":1,\"stage\":\"ready\"}");
    if (fflush(stdout)) return 1;
    if (!go()) return purge_finish("refused", "cancelled", false);
    if (fstat(source, &s) || !matches(&s, &e) || !named_matches(item, slot, &e) ||
        !directory_matches(argv[2], rd, ri, argv[5], item))
        return purge_finish("refused", "source-changed", false);

    /* A fresh private hold. mkdir is not a byte effect; failures refuse. */
    if (mkdirat(item, hold, 0700))
        return purge_finish("refused", errno == EEXIST ? "occupied" : reason_for_errno(errno),
                            false);
    int held = openat(item, hold, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    uint64_t held_mount;
    if (held < 0 || !private_directory(held) || !child_is(item, hold, held) ||
        !mount_id(held, &held_mount) || held_mount != item_mount || !empty_directory(held)) {
        /* Only an empty directory can be removed this way; nothing else is touched. */
        unlinkat(item, hold, AT_REMOVEDIR);
        return purge_finish("refused", "unsafe-storage", false);
    }
    if (fsync(item)) {
        unlinkat(item, hold, AT_REMOVEDIR);
        return purge_finish("refused", "sync-failed", false);
    }

    /* Even an error can be an uncertain effect on network filesystems. */
    if (renameat2(item, slot, held, "entry", RENAME_NOREPLACE))
        return purge_finish("uncertain", reason_for_errno(errno), true);
    struct stat arrived;
    if (fstatat(held, "entry", &arrived, AT_SYMLINK_NOFOLLOW) || fstat(source, &s) ||
        !matches(&s, &e) || !matches(&arrived, &e) || !same_inode(&arrived, &s) ||
        !absent(item, slot) || !child_is(item, hold, held) ||
        !directory_matches(argv[2], rd, ri, argv[5], item)) {
        /* Whatever arrived is preserved in the hold, never removed. */
        fsync(held);
        fsync(item);
        return purge_finish("held", "source-changed", true);
    }
    if (fsync(held) || fsync(item)) return purge_finish("held", "sync-failed", true);

    /* The only removal: one verified name inside this process's fresh hold. */
    if (unlinkat(held, "entry", 0)) return purge_finish("uncertain", reason_for_errno(errno), true);
    if (fstat(source, &s) || (uintmax_t)s.st_nlink != e.links - 1 || !absent(held, "entry"))
        return purge_finish("uncertain", "link-count", true);
    if (fsync(held)) return purge_finish("uncertain", "sync-failed", true);
    if (unlinkat(item, hold, AT_REMOVEDIR)) return purge_finish("uncertain", "hold-retained", true);
    if (fsync(item)) return purge_finish("uncertain", "sync-failed", true);
    return purge_finish("purged", "complete", true);
}

static int database_owner_main(int argc, char **argv) {
    uintmax_t start;
    if (argc != 4 || !number(argv[2], &start) || start >= (UINT64_C(1) << 62) || (start & 1))
        return 1;
    bool shared = !strcmp(argv[3], "shared");
    if (!shared && strcmp(argv[3], "exclusive")) return 1;
    const int fd = 3;
    struct stat status;
    if (fstat(fd, &status) || !S_ISDIR(status.st_mode) || flock(fd, LOCK_EX)) return 1;
    struct flock check = {
        .l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = start, .l_len = shared ? 1 : 2,
    };
    int result = 1;
    if (!fcntl(fd, F_OFD_GETLK, &check)) {
        if (check.l_type != F_UNLCK) result = 73;
        else {
            struct flock hold = {
                .l_type = F_RDLCK, .l_whence = SEEK_SET, .l_start = start + shared, .l_len = 1,
            };
            result = fcntl(fd, F_OFD_SETLK, &hold) != 0;
        }
    }
    return flock(fd, LOCK_UN) ? 1 : result;
}

int main(int argc, char **argv) {
    if (argc >= 2 && !strcmp(argv[1], "database-owner-v1")) return database_owner_main(argc, argv);
    if (argc == 2 && !strcmp(argv[1], "--version")) {
        puts(CONTRACT " 1");
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "--purge-version")) {
        puts(PURGE_CONTRACT " 1");
        return 0;
    }
    if (argc >= 2 && !strcmp(argv[1], "purge-v1")) return purge_main(argc, argv);
    struct expected e;
    uintmax_t sd, si, dd, di;
    if (argc != 15 || strcmp(argv[1], "move-v1") ||
        !relative_path(argv[4]) || !relative_path(argv[5]) ||
        !number(argv[6], &sd) || !number(argv[7], &si) ||
        !number(argv[8], &dd) || !number(argv[9], &di) ||
        !number(argv[10], &e.device) || !number(argv[11], &e.inode) ||
        !number(argv[12], &e.size) || !decimal(argv[13], true, &e.mtime) ||
        !number(argv[14], &e.links) || !e.links || e.links > 65535)
        return finish("refused", "invalid-plan", false);

    int source_root = root_open(argv[2], sd, si);
    if (source_root < 0) return finish("refused", reason_for_errno(errno), false);
    int destination_root = root_open(argv[3], dd, di);
    if (destination_root < 0) return finish("refused", reason_for_errno(errno), false);
    if (sd != dd || sd != e.device)
        return finish("refused", "cross-device-or-mount", false);
    char *source_name, *destination_name;
    int source_parent = parent_open(source_root, argv[4], &source_name);
    if (source_parent < 0) return finish("refused", reason_for_errno(errno), false);
    int destination_parent = parent_open(destination_root, argv[5], &destination_name);
    if (destination_parent < 0) return finish("refused", reason_for_errno(errno), false);
    uint64_t source_mount, destination_mount;
    if (!mount_id(source_parent, &source_mount) || !mount_id(destination_parent, &destination_mount))
        return finish("refused", "unsupported", false);
    if (source_mount != destination_mount)
        return finish("refused", "cross-device-or-mount", false);
    int source = openat(source_parent, source_name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    struct stat s;
    if (source < 0 || fstat(source, &s) || !matches(&s, &e) ||
        !named_matches(source_parent, source_name, &e))
        return finish("refused", "source-changed", false);
    if (!fstatat(destination_parent, destination_name, &s, AT_SYMLINK_NOFOLLOW))
        return finish("refused", "occupied", false);
    if (errno != ENOENT) return finish("refused", "io", false);

    puts("{\"contract\":\"" CONTRACT "\",\"version\":1,\"stage\":\"ready\"}");
    if (fflush(stdout)) return 1;
    if (!go()) return finish("refused", "cancelled", false);
    if (fstat(source, &s) || !matches(&s, &e) ||
        !named_matches(source_parent, source_name, &e) ||
        !namespace_matches(argv[2], sd, si, argv[4], source_parent) ||
        !namespace_matches(argv[3], dd, di, argv[5], destination_parent))
        return finish("refused", "source-changed", false);

    /* Even an error can be an uncertain effect on network filesystems. */
    if (renameat2(source_parent, source_name, destination_parent, destination_name, RENAME_NOREPLACE))
        return finish("uncertain", reason_for_errno(errno), true);
    if (fstat(source, &s) || !matches(&s, &e) ||
        !named_matches(destination_parent, destination_name, &e) ||
        !namespace_matches(argv[2], sd, si, argv[4], source_parent) ||
        !namespace_matches(argv[3], dd, di, argv[5], destination_parent))
        return finish("uncertain", "source-changed", true);
    if (!fstatat(source_parent, source_name, &s, AT_SYMLINK_NOFOLLOW) || errno != ENOENT)
        return finish("uncertain", "source-changed", true);
    if (fsync(source_parent) || fsync(destination_parent))
        return finish("uncertain", "sync-failed", true);
    return finish("moved", "complete", true);
}
