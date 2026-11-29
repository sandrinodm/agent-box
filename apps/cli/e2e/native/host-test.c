#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#else
#define _GNU_SOURCE
#endif

#include <assert.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

int32_t abx_account(uint32_t);
int32_t abx_exec(const uint8_t *, size_t, const uint8_t *, size_t);
int32_t abx_spawn_wait(const uint8_t *, size_t, const uint8_t *, size_t);
int32_t abx_spawn_worker(const uint8_t *, size_t, const uint8_t *, size_t);
int32_t abx_lock(const uint8_t *, size_t);
int32_t abx_unlock(int32_t);

static const uint8_t env[] = "PROBE=clean";
static const int high_fd = 1500;

#ifdef __linux__
// Pause precisely between descriptor isolation and exec so a different thread can
// create an inheritable fd. The production object is linked without recompiling it.
static pthread_barrier_t ticker;
static int race, deny_range, deny_detach;
pid_t __real_setsid(void);
pid_t __wrap_setsid(void) {
    if (deny_detach) {
        errno = EPERM;
        return -1;
    }
    return __real_setsid();
}

int __real_close_range(unsigned, unsigned, int);
int __wrap_close_range(unsigned low, unsigned high, int flags) {
    if (deny_range) {
        errno = ENOSYS;
        return -1;
    }
    int result = __real_close_range(low, high, flags);
    if (race && result == 0) {
        pthread_barrier_wait(&ticker);
        pthread_barrier_wait(&ticker);
    }
    return result;
}

static void *open_after_range(void *unused) {
    (void)unused;
    pthread_barrier_wait(&ticker);
    assert(dup2(9, high_fd + 1) == high_fd + 1);
    pthread_barrier_wait(&ticker);
    return NULL;
}
#endif

static void seed_fds(void) {
    struct rlimit limit;
    assert(getrlimit(RLIMIT_NOFILE, &limit) == 0);
    if (limit.rlim_cur <= (rlim_t)high_fd + 1) {
        limit.rlim_cur = high_fd + 2;
        assert(setrlimit(RLIMIT_NOFILE, &limit) == 0);
    }
    int fd = open("/dev/null", O_RDWR);
    assert(fd >= 0 && dup2(fd, 9) == 9 && dup2(fd, high_fd) == high_fd);
}

static void check_fds(void) {
    assert(getenv("AMBIENT_PROBE") == NULL);
    assert(getenv("PROBE") && strcmp(getenv("PROBE"), "clean") == 0);
    DIR *fds = opendir("/dev/fd");
    assert(fds);
    struct dirent *entry;
    while ((entry = readdir(fds)) != NULL) {
        char *end;
        long fd = strtol(entry->d_name, &end, 10);
        if (*end == '\0' && fd > 2 && fd != dirfd(fds)) {
            assert(fcntl((int)fd, F_GETFD) == -1 && errno == EBADF);
        }
    }
    closedir(fds);
}

static void inspect(const char *mode, const char *report) {
    check_fds();
    if (strcmp(mode, "closed") == 0) {
        for (int fd = 0; fd <= 2; fd++) {
            assert(fcntl(fd, F_GETFD) == -1 && errno == EBADF);
        }
    } else if (strcmp(mode, "worker") == 0) {
        struct stat expected, actual;
        assert(stat("/dev/null", &expected) == 0);
        for (int fd = 0; fd <= 2; fd++) {
            assert(fstat(fd, &actual) == 0 && S_ISCHR(actual.st_mode));
            assert(actual.st_rdev == expected.st_rdev);
        }
        assert(open("/dev/tty", O_RDWR) == -1 && errno == ENXIO);
    }
    FILE *out = fopen(report, "w");
    assert(out && fprintf(out, "%ld\n", (long)getpid()) > 0 && fclose(out) == 0);
}

static void configure_signals(void) {
    sigset_t block;
    sigemptyset(&block);
    sigaddset(&block, SIGTERM);
    assert(sigprocmask(SIG_BLOCK, &block, NULL) == 0);
    assert(signal(SIGQUIT, SIG_IGN) != SIG_ERR);
}

static void check_signals(void) {
    sigset_t mask;
    struct sigaction action;
    assert(sigprocmask(SIG_BLOCK, NULL, &mask) == 0 && sigismember(&mask, SIGTERM));
    assert(sigaction(SIGQUIT, NULL, &action) == 0 && action.sa_handler == SIG_IGN);
}

static void report_signal(int sig) {
    char byte = sig == SIGINT ? 'I' : 'Q';
    ssize_t wrote = write(STDOUT_FILENO, &byte, 1);
    (void)wrote;
}

static void interrupt_wait(int sig) {
    (void)sig;
}

static int lock_case(const char *mode, const char *path) {
    int fd = abx_lock((const uint8_t *)path, strlen(path));
    if (fd < 0) {
        return -fd;
    }
    assert(fd > 2 && (fcntl(fd, F_GETFD) & FD_CLOEXEC));
    if (strcmp(mode, "hold") == 0) {
        assert(write(1, "R", 1) == 1);
        char byte;
        assert(read(0, &byte, 1) == 1);
    }
    return abx_unlock(fd);
}

int main(int argc, char **argv) {
    assert(argc >= 2 && geteuid() != 0);
    const char *mode = argv[1];
    if (strcmp(mode, "account") == 0) return abx_account(geteuid());
    if (strcmp(mode, "inspect") == 0) {
        assert(argc == 4 || argc == 5);
        if (argc == 5) {
            // The launcher must already have returned before the test releases us.
            alarm(10);
            struct timespec tick = {.tv_nsec = 10000000};
            while (access(argv[4], F_OK) != 0) {
                assert(errno == ENOENT);
                nanosleep(&tick, NULL);
            }
        }
        inspect(argv[2], argv[3]);
        return 0;
    }
    if (strcmp(mode, "signals") == 0) {
        check_signals();
        return 37;
    }
    if (strcmp(mode, "listen") == 0) {
        assert(signal(SIGINT, report_signal) != SIG_ERR);
        assert(signal(SIGQUIT, report_signal) != SIG_ERR);
        assert(write(1, "R", 1) == 1);
        for (;;) pause();
    }
    if (strcmp(mode, "hold") == 0 || strcmp(mode, "lock") == 0) {
        assert(argc == 3);
        return lock_case(mode, argv[2]);
    }

    assert(argc >= 4);
    seed_fds();
    const char *setup = argv[2];
    if (strcmp(setup, "closed") == 0 || strcmp(setup, "closed-big") == 0) {
        for (int fd = 0; fd <= 2; fd++) close(fd);
    } else if (strcmp(setup, "mask") == 0) {
        configure_signals();
    }
#ifdef __linux__
    if (strcmp(setup, "race") == 0) {
        pthread_t thread;
        race = 1;
        assert(pthread_barrier_init(&ticker, NULL, 2) == 0);
        assert(pthread_create(&thread, NULL, open_after_range, NULL) == 0);
    }
    deny_range = strcmp(setup, "unsupported") == 0;
    deny_detach = strcmp(setup, "detach-failure") == 0;
#endif
    size_t size = 0;
    for (int i = 3; i < argc; i++) size += strlen(argv[i]) + 1;
    uint8_t *block = malloc(size);
    assert(block);
    size_t offset = 0;
    for (int i = 3; i < argc; i++) {
        size_t count = strlen(argv[i]) + 1;
        memcpy(block + offset, argv[i], count);
        offset += count;
    }
    if (strcmp(mode, "exec") == 0) {
        return abx_exec(block, size, env, sizeof(env));
    }
    if (strcmp(mode, "worker") == 0) {
        if (strcmp(setup, "closed-big") == 0) {
            size_t length = (size_t)sysconf(_SC_ARG_MAX) + 1;
            uint8_t *large = malloc(length);
            assert(large);
            memset(large, 'x', length);
            large[1] = '=';
            large[length - 1] = 0;
            return abx_spawn_worker(block, size, large, length);
        }
        int result = abx_spawn_worker(block, size, env, sizeof(env));
        if (result == 0) {
            assert(waitpid(-1, NULL, WNOHANG) == -1 && errno == ECHILD);
        }
        return result;
    }
    assert(strcmp(mode, "wait") == 0);
    struct sigaction interrupt = {.sa_handler = interrupt_wait};
    sigemptyset(&interrupt.sa_mask);
    assert(sigaction(SIGUSR1, &interrupt, NULL) == 0);
    int result = abx_spawn_wait(block, size, env, sizeof(env));
    if (strcmp(setup, "mask") == 0) check_signals();
    // Errors are negative at the ABI. Assert the raw value before mapping it for Python.
    if (strcmp(setup, "enoent") == 0) assert(result == -ENOENT);
    if (strcmp(setup, "eacces") == 0) assert(result == -EACCES);
    return result < 0 ? -result : result;
}
