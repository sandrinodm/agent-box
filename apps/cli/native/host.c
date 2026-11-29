#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#elif defined(__linux__)
#define _GNU_SOURCE
#else
#error Unsupported host platform
#endif

#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#ifdef __APPLE__
#include <libproc.h>
#else
#include <pthread.h>
#endif
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static char **split_block(const uint8_t *block, size_t length) {
    if (length > 0 && block[length - 1] != 0) {
        return NULL;
    }

    size_t count = 0;
    for (size_t index = 0; index < length; index++) {
        if (block[index] == 0) {
            count++;
        }
    }

    char **values = calloc(count + 1, sizeof(*values));
    if (!values) {
        return NULL;
    }

    size_t item = 0;
    for (size_t index = 0; index < length; index++) {
        if (index == 0 || block[index - 1] == 0) {
            values[item++] = (char *)&block[index];
        }
    }
    return values;
}

#ifdef __APPLE__
static void close_inherited_descriptors(void) {
    int pid = getpid();
    int bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
    int capacity = bytes + 16 * PROC_PIDLISTFD_SIZE;
    struct proc_fdinfo *infos = malloc((size_t)capacity);
    if (infos) {
        int used = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, infos, capacity);
        if (used > 0 && used < capacity) {
            for (size_t index = 0; index < (size_t)used / PROC_PIDLISTFD_SIZE; index++) {
                if (infos[index].proc_fd > STDERR_FILENO) {
                    close(infos[index].proc_fd);
                }
            }
            free(infos);
            return;
        }
        free(infos);
    }

    int limit = getdtablesize();
    for (int fd = STDERR_FILENO + 1; fd < limit; fd++) {
        close(fd);
    }
}
#endif

// The compiler lends these NUL-delimited UTF-8 blocks until the call returns.
int32_t abx_exec(const uint8_t *args, size_t args_len, const uint8_t *env, size_t env_len) {
    if (args_len < 2 || args[0] != '/') {
        fputs("abx: invalid executable path\n", stderr);
        return 126;
    }

    char **argv = split_block(args, args_len);
    char **envp = split_block(env, env_len);
    if (!argv || !envp) {
        free(argv);
        free(envp);
        fputs("abx: invalid executable arguments or environment\n", stderr);
        return 126;
    }

    fflush(NULL);
#ifdef __APPLE__
    close_inherited_descriptors();
#else
    // A ticker can still open descriptors. Separate the calling thread's table and
    // mark it in the same syscall. An unsupported kernel must stop the handoff.
    if (close_range(3, ~0U, CLOSE_RANGE_UNSHARE | CLOSE_RANGE_CLOEXEC) < 0) {
        perror("abx: isolating executable descriptors");
        _exit(126);
    }
#endif
    execve(argv[0], argv, envp);

    // The descriptors above 2 are gone, so the runtime cannot continue. The caller only passes the
    // status to exit, so leave directly with the conventional shell status.
    int error = errno;
    perror("abx: executing smolvm");
    _exit(error == ENOENT ? 127 : 126);
}

// The signals abx relays to a one-shot child while it waits for it.
static const int forwarded_signals[] = {SIGHUP, SIGINT, SIGQUIT, SIGTERM};
#define FORWARDED_COUNT (sizeof(forwarded_signals) / sizeof(forwarded_signals[0]))

static volatile sig_atomic_t forward_pid = 0;
static volatile sig_atomic_t pending_signal = 0;
static volatile sig_atomic_t keyboard_reaches_child = 0;

// Whether abx runs in the foreground process group of a terminal on a standard descriptor. The
// terminal then sends Ctrl-C and Ctrl-\ to the child as well, since it shares abx's group.
static int in_terminal_foreground(void) {
    pid_t group = getpgrp();
    for (int fd = STDIN_FILENO; fd <= STDERR_FILENO; fd++) {
        if (isatty(fd) && tcgetpgrp(fd) == group) {
            return 1;
        }
    }
    return 0;
}

// SIGTERM and SIGHUP are always relayed. SIGINT and SIGQUIT are relayed unless abx is in the
// terminal's foreground group: macOS does not tell a keyboard signal apart from one sent with kill,
// and the keyboard one already reached the child, so relaying it would deliver a second Ctrl-C.
static void forward_signal(int signal_number, siginfo_t *info, void *context) {
    (void)info;
    (void)context;
    int keyboard = signal_number == SIGINT || signal_number == SIGQUIT;
    if (keyboard && keyboard_reaches_child) {
        return;
    }

    pid_t child = (pid_t)forward_pid;
    if (child > 0) {
        kill(child, signal_number);
    } else {
        pending_signal = signal_number;
    }
}

// Runs a one-shot command as a child with only the standard descriptors, relays termination
// signals to it, and waits. Returns its exit status, 128 plus the signal that killed it, or a
// negative errno when it could not be started.
int32_t abx_spawn_wait(const uint8_t *args, size_t args_len, const uint8_t *env, size_t env_len) {
    if (args_len < 2 || args[0] != '/') {
        return -EINVAL;
    }

    char **argv = split_block(args, args_len);
    char **envp = split_block(env, env_len);
    if (!argv || !envp) {
        free(argv);
        free(envp);
        return -EINVAL;
    }

    sigset_t forwarded;
    sigset_t original_mask;
    sigemptyset(&forwarded);
    for (size_t index = 0; index < FORWARDED_COUNT; index++) {
        sigaddset(&forwarded, forwarded_signals[index]);
    }
    sigprocmask(SIG_BLOCK, &forwarded, &original_mask);

    // Signals abx ignores stay ignored in the child, as they would across execve; the rest start
    // with their default action there.
    struct sigaction previous[FORWARDED_COUNT];
    struct sigaction relay;
    memset(&relay, 0, sizeof(relay));
    relay.sa_sigaction = forward_signal;
    relay.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&relay.sa_mask);
    sigset_t defaults;
    sigemptyset(&defaults);
    forward_pid = 0;
    pending_signal = 0;
    keyboard_reaches_child = in_terminal_foreground();
    for (size_t index = 0; index < FORWARDED_COUNT; index++) {
        int signal_number = forwarded_signals[index];
        sigaction(signal_number, NULL, &previous[index]);
        if (previous[index].sa_handler != SIG_IGN) {
            sigaddset(&defaults, signal_number);
            sigaction(signal_number, &relay, NULL);
        }
    }

    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attr;
    pid_t child = 0;
    int result = posix_spawn_file_actions_init(&actions);
    if (result == 0) {
        result = posix_spawnattr_init(&attr);
        if (result == 0) {
#ifdef __APPLE__
            short flags = POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF;
#else
            short flags = POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF;
#endif
            result = posix_spawnattr_setflags(&attr, flags);
            if (!result) {
                result = posix_spawnattr_setsigmask(&attr, &original_mask);
            }
            if (!result) {
                result = posix_spawnattr_setsigdefault(&attr, &defaults);
            }
#ifdef __APPLE__
            for (int fd = 0; !result && fd <= STDERR_FILENO; fd++) {
                result = posix_spawn_file_actions_addinherit_np(&actions, fd);
            }
#else
            if (!result) {
                result = posix_spawn_file_actions_addclosefrom_np(&actions, STDERR_FILENO + 1);
            }
#endif

            if (!result) {
                fflush(NULL);
                result = posix_spawn(&child, argv[0], &actions, &attr, argv, envp);
            }
            posix_spawnattr_destroy(&attr);
        }
        posix_spawn_file_actions_destroy(&actions);
    }

    free(argv);
    free(envp);
    int32_t status_code = -result;
    if (result == 0) {
        forward_pid = child;
        sigprocmask(SIG_SETMASK, &original_mask, NULL);
        if (pending_signal != 0) {
            kill(child, pending_signal);
        }

        int status = 0;
        pid_t waited;
        do {
            waited = waitpid(child, &status, 0);
        } while (waited < 0 && errno == EINTR);

        if (waited != child) {
            status_code = -ECHILD;
        } else if (WIFSIGNALED(status)) {
            status_code = 128 + WTERMSIG(status);
        } else {
            status_code = WEXITSTATUS(status);
        }
        sigprocmask(SIG_BLOCK, &forwarded, NULL);
    }

    forward_pid = 0;
    for (size_t index = 0; index < FORWARDED_COUNT; index++) {
        if (previous[index].sa_handler != SIG_IGN) {
            sigaction(forwarded_signals[index], &previous[index], NULL);
        }
    }
    sigprocmask(SIG_SETMASK, &original_mask, NULL);
    return status_code;
}

int32_t abx_lock(const uint8_t *bytes, size_t length) {
    if (length == 0 || memchr(bytes, 0, length)) {
        return -EINVAL;
    }

    char *path = strndup((const char *)bytes, length);
    if (!path) {
        return -ENOMEM;
    }

    int fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0600);
    int error = errno;
    free(path);
    if (fd < 0) {
        return -error;
    }

    // Keep a lock from taking over a standard descriptor closed by the caller.
    if (fd <= STDERR_FILENO) {
        int lock_fd = fcntl(fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
        error = errno;
        close(fd);
        if (lock_fd < 0) {
            return -error;
        }
        fd = lock_fd;
    }

    struct stat info;
    if (fstat(fd, &info) < 0 || !S_ISREG(info.st_mode) || info.st_uid != geteuid()) {
        close(fd);
        return -EACCES;
    }
#ifdef __linux__
    if ((info.st_mode & 07777) != 0600) {
        close(fd);
        return -EACCES;
    }
#endif

    if (flock(fd, LOCK_EX | LOCK_NB) < 0) {
        error = errno;
        close(fd);
        return -error;
    }
    return fd;
}

int32_t abx_unlock(int32_t fd) {
    return close(fd);
}

#ifdef __APPLE__
// Runs in a forked intermediate process, so the worker is reparented to init and never needs to be
// waited for. Its spawn failure code, if any, is reported back through the pipe.
static int spawn_reparented(
    const char *self,
    const posix_spawn_file_actions_t *actions,
    const posix_spawnattr_t *attr,
    char **argv,
    char **envp
) {
    int fds[2];
    if (pipe(fds) < 0) {
        return errno;
    }
    fcntl(fds[0], F_SETFD, FD_CLOEXEC);
    fcntl(fds[1], F_SETFD, FD_CLOEXEC);

    pid_t child = fork();
    if (child < 0) {
        int error = errno;
        close(fds[0]);
        close(fds[1]);
        return error;
    }

    if (child == 0) {
        close(fds[0]);
        pid_t worker;
        int failure = posix_spawn(&worker, self, actions, attr, argv, envp);
        if (failure != 0) {
            ssize_t written = write(fds[1], &failure, sizeof(failure));
            (void)written;
        }
        _exit(0);
    }

    close(fds[1]);
    int result = 0;
    ssize_t received;
    do {
        received = read(fds[0], &result, sizeof(result));
    } while (received < 0 && errno == EINTR);
    if (received != (ssize_t)sizeof(result)) {
        result = 0;
    }
    close(fds[0]);

    int status;
    pid_t waited;
    do {
        waited = waitpid(child, &status, 0);
    } while (waited < 0 && errno == EINTR);
    if (result == 0 && waited == child && !(WIFEXITED(status) && WEXITSTATUS(status) == 0)) {
        result = ECHILD;
    }
    return result;
}

// Start the same signed-in user's compiled worker without a terminal or inherited lock FDs.
int32_t abx_spawn_worker(const uint8_t *args, size_t args_len, const uint8_t *env, size_t env_len) {
    char self[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath(getpid(), self, sizeof(self)) <= 0) {
        return -1;
    }

    char **argv = split_block(args, args_len);
    char **envp = split_block(env, env_len);
    if (!argv || !envp) {
        free(argv);
        free(envp);
        return -1;
    }

    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attr;
    int result = posix_spawn_file_actions_init(&actions);
    if (result == 0) {
        result = posix_spawnattr_init(&attr);
        if (result == 0) {
            result = posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSID);
            for (int fd = 0; !result && fd <= STDERR_FILENO; fd++) {
                result = posix_spawn_file_actions_addopen(&actions, fd, "/dev/null", O_RDWR, 0);
            }

            if (!result) {
                result = spawn_reparented(self, &actions, &attr, argv, envp);
            }
            posix_spawnattr_destroy(&attr);
        }
        posix_spawn_file_actions_destroy(&actions);
    }

    free(argv);
    free(envp);
    return result;
}
#else
// Only the write end survives in the forked lineage. A complete errno reports setup or
// exec failure. Successful exec closes the writer, and the intermediate must exit cleanly.
static _Noreturn void worker_failure(int writer, int error) {
    ssize_t count;
    do {
        count = write(writer, &error, sizeof(error));
    } while (count < 0 && errno == EINTR);
    _exit(1);
}

// Called in a private fd table, with signals blocked. Use only async-signal-safe
// operations and the Linux close_range syscall wrapper until exec.
static _Noreturn void launch_worker(int writer, char **argv, char **envp, const sigset_t *mask) {
    if (writer <= STDERR_FILENO) {
        int moved = fcntl(writer, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
        if (moved < 0) {
            worker_failure(writer, errno);
        }
        close(writer);
        writer = moved;
    }

    if (setsid() < 0) {
        worker_failure(writer, errno);
    }
    int null_fd = open("/dev/null", O_RDWR);
    if (null_fd < 0) {
        worker_failure(writer, errno);
    }
    for (int fd = STDIN_FILENO; fd <= STDERR_FILENO; fd++) {
        if (dup2(null_fd, fd) < 0) {
            worker_failure(writer, errno);
        }
    }
    if (close_range(3, ~0U, CLOSE_RANGE_CLOEXEC) < 0) {
        worker_failure(writer, errno);
    }

    // Match exec's treatment of caught and ignored dispositions before unblocking.
    struct sigaction reset = {.sa_handler = SIG_DFL};
    sigemptyset(&reset.sa_mask);
    for (int sig = 1; sig < NSIG; sig++) {
        struct sigaction action;
        if (sigaction(sig, NULL, &action) < 0) {
            if (errno == EINVAL) {
                continue; // glibc reserves internal signals
            }
            worker_failure(writer, errno);
        }
        if (action.sa_handler != SIG_IGN && action.sa_handler != SIG_DFL &&
            sigaction(sig, &reset, NULL) < 0) {
            worker_failure(writer, errno);
        }
    }

    pid_t worker = _Fork();
    if (worker < 0) {
        worker_failure(writer, errno);
    }
    if (worker > 0) {
        _exit(0);
    }
    if (sigprocmask(SIG_SETMASK, mask, NULL) < 0) {
        worker_failure(writer, errno);
    }
    // The kernel follows this reference to the running inode even after an upgrade.
    execve("/proc/self/exe", argv, envp);
    worker_failure(writer, errno);
}

static int wait_for_worker_exec(pid_t intermediate, int reader) {
    int result = 0;
    ssize_t received;
    do {
        received = read(reader, &result, sizeof(result));
    } while (received < 0 && errno == EINTR);
    if (received < 0) {
        result = errno;
    } else if (received != 0 && received != sizeof(result)) {
        result = EIO;
    }
    close(reader);

    int status;
    pid_t waited;
    do {
        waited = waitpid(intermediate, &status, 0);
    } while (waited < 0 && errno == EINTR);
    if (result || waited < 0) {
        return result ? result : errno;
    }
    return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : ECHILD;
}

static int spawn_detached(char **argv, char **envp) {
    int fds[2];
    if (pipe2(fds, O_CLOEXEC) < 0) {
        return errno;
    }

    sigset_t all, original;
    sigfillset(&all);
    int error = pthread_sigmask(SIG_BLOCK, &all, &original);
    if (error) {
        close(fds[0]);
        close(fds[1]);
        return error;
    }
    pid_t child = _Fork();
    error = errno;
    if (child == 0) {
        close(fds[0]);
        launch_worker(fds[1], argv, envp, &original);
    }
    pthread_sigmask(SIG_SETMASK, &original, NULL);
    close(fds[1]);
    if (child < 0) {
        close(fds[0]);
        return error;
    }
    return wait_for_worker_exec(child, fds[0]);
}

int32_t abx_spawn_worker(const uint8_t *args, size_t args_len, const uint8_t *env, size_t env_len) {
    if (!args_len || !args[0]) {
        return -1;
    }
    char **argv = split_block(args, args_len);
    char **envp = split_block(env, env_len);
    int result = argv && envp ? spawn_detached(argv, envp) : -1;
    free(argv);
    free(envp);
    return result;
}
#endif

// A fresh lookup process emits only the fields used by the caller, in getent's record format.
// Oversized and ambiguous records must fail before they can grant trust.
#define NSS_BUFFER_LIMIT (4U * 1024 * 1024)

static int valid_nss_field(const char *value) {
    return value && *value && !strpbrk(value, ":\n");
}

int32_t abx_account(uint32_t uid) {
    for (size_t size = 1024; size <= NSS_BUFFER_LIMIT; size *= 2) {
        char *buffer = malloc(size);
        if (!buffer) return 1;
        struct passwd entry, *result = NULL;
        int error = getpwuid_r(uid, &entry, buffer, size, &result);
        int ok = !error && result && result->pw_uid == uid &&
                 valid_nss_field(result->pw_name) && valid_nss_field(result->pw_dir) &&
                 printf("%s:x:%u:%u::%s:\n", result->pw_name, uid,
                        (unsigned)result->pw_gid, result->pw_dir) >= 0 && fflush(stdout) == 0;
        free(buffer);
        if (error != ERANGE) return ok ? 0 : 1;
    }
    return 1;
}
