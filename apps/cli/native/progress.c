#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#elif defined(__linux__)
#define _DEFAULT_SOURCE
#endif

#include <errno.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

// One animated status line on stderr. The CLI blocks in synchronous child processes, so the frames
// come from this thread instead of the JavaScript event loop.

enum { FRAME_INTERVAL_NS = 80 * 1000 * 1000, LABEL_BYTES = 4096 };

static const char *const frames[] = { "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏" };
#define FRAME_COUNT (sizeof(frames) / sizeof(frames[0]))

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t wake = PTHREAD_COND_INITIALIZER;
static pthread_t ticker;
static bool running;
static bool stopping;
static char prefix[LABEL_BYTES];
static char label[LABEL_BYTES];
static struct timespec started;
static size_t frame;
static bool color;

static void write_all(const char *text, size_t length) {
    while (length > 0) {
        ssize_t written = write(STDERR_FILENO, text, length);
        if (written < 0) {
            if (errno == EINTR) {
                continue;
            }
            return;
        }
        text += written;
        length -= (size_t)written;
    }
}

static void write_text(const char *text) {
    write_all(text, strlen(text));
}

static void copy_text(char *target, const uint8_t *bytes, size_t length) {
    size_t count = length < LABEL_BYTES - 1 ? length : LABEL_BYTES - 1;
    memcpy(target, bytes, count);
    target[count] = '\0';
}

static long elapsed_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (long)(now.tv_sec - started.tv_sec) * 1000L + (now.tv_nsec - started.tv_nsec) / 1000000L;
}

// Counts terminal cells as UTF-8 code points, skipping SGR sequences. Wide characters are rare in
// labels, so counting one cell each is close enough to keep the line from wrapping.
static size_t visible_width(const char *text) {
    size_t width = 0;
    for (const unsigned char *at = (const unsigned char *)text; *at; at++) {
        if (*at == 033) {
            while (*at && *at != 'm') {
                at++;
            }
            if (!*at) {
                break;
            }
            continue;
        }
        if ((*at & 0xC0) != 0x80) {
            width++;
        }
    }
    return width;
}

static size_t terminal_columns(void) {
    struct winsize size;
    if (ioctl(STDERR_FILENO, TIOCGWINSZ, &size) != 0) {
        return 0;
    }
    return size.ws_col;
}

// Writes at most `cells` code points of `text`, ending with an ellipsis when it had to cut.
static void write_clipped(const char *text, size_t cells) {
    size_t width = visible_width(text);
    if (width <= cells) {
        write_text(text);
        return;
    }
    if (cells == 0) {
        return;
    }

    size_t kept = 0;
    size_t length = 0;
    while (text[length]) {
        if (((unsigned char)text[length] & 0xC0) != 0x80) {
            if (kept == cells - 1) {
                break;
            }
            kept++;
        }
        length++;
    }
    write_all(text, length);
    write_text("…");
}

// Callers hold the lock. The line is cleared first so a shorter label leaves no residue, and the
// label is clipped so the line never wraps: a wrapped line cannot be redrawn in place.
static void draw(void) {
    char seconds[32] = "";
    // Same format as the finished line in progress.ts: tenths under 10s, then seconds, then minutes.
    long ms = elapsed_ms();
    long whole = (ms + 500) / 1000;
    if (ms < 10000) {
        snprintf(seconds, sizeof(seconds), "  %ld.%lds", ms / 1000, (ms % 1000) / 100);
    } else if (whole < 60) {
        snprintf(seconds, sizeof(seconds), "  %lds", whole);
    } else {
        snprintf(seconds, sizeof(seconds), "  %ldm %02lds", whole / 60, whole % 60);
    }

    write_text("\r\033[K");
    write_text(prefix);
    write_text(color ? "\033[1;33m" : "");
    write_text(frames[frame % FRAME_COUNT]);
    write_text(color ? "\033[0m " : " ");
    size_t columns = terminal_columns();
    size_t used = visible_width(prefix) + 2 + visible_width(seconds) + 1;
    if (columns == 0) {
        write_text(label);
    } else {
        write_clipped(label, columns > used ? columns - used : 0);
    }
    write_text(color ? "\033[2m" : "");
    write_text(seconds);
    write_text(color ? "\033[0m" : "");
}

static void clear(void) {
    write_text("\r\033[K");
}

static void *animate(void *unused) {
    (void)unused;
    pthread_mutex_lock(&lock);
    while (!stopping) {
        draw();
        frame++;
        struct timespec deadline;
        clock_gettime(CLOCK_REALTIME, &deadline);
        deadline.tv_nsec += FRAME_INTERVAL_NS;
        if (deadline.tv_nsec >= 1000000000L) {
            deadline.tv_sec++;
            deadline.tv_nsec -= 1000000000L;
        }
        while (!stopping && pthread_cond_timedwait(&wake, &lock, &deadline) == 0) {
            // A label change or a printed line wakes the thread early; keep the frame cadence.
            draw();
        }
    }
    clear();
    pthread_mutex_unlock(&lock);
    return NULL;
}

// Shows `lead` + spinner + `text`, restarting the elapsed clock. `styled` is 1 to color the frame
// and the elapsed time. Returns 0 or an errno value.
int32_t abx_progress_start(
    const uint8_t *lead,
    size_t lead_len,
    const uint8_t *text,
    size_t text_len,
    int32_t styled
) {
    pthread_mutex_lock(&lock);
    color = styled == 1;
    copy_text(prefix, lead, lead_len);
    copy_text(label, text, text_len);
    clock_gettime(CLOCK_MONOTONIC, &started);
    if (running) {
        pthread_cond_signal(&wake);
        pthread_mutex_unlock(&lock);
        return 0;
    }

    stopping = false;
    int result = pthread_create(&ticker, NULL, animate, NULL);
    running = result == 0;
    pthread_mutex_unlock(&lock);
    return result;
}

// Prints `text` as a permanent line above the spinner, or on its own when no spinner is shown.
int32_t abx_progress_print(const uint8_t *text, size_t text_len) {
    pthread_mutex_lock(&lock);
    if (running) {
        clear();
    }
    write_all((const char *)text, text_len);
    if (running) {
        draw();
    }
    pthread_mutex_unlock(&lock);
    return 0;
}

// Removes the spinner line and waits for the thread to finish drawing.
int32_t abx_progress_stop(void) {
    pthread_mutex_lock(&lock);
    if (!running) {
        pthread_mutex_unlock(&lock);
        return 0;
    }
    stopping = true;
    pthread_cond_signal(&wake);
    pthread_mutex_unlock(&lock);

    pthread_join(ticker, NULL);
    pthread_mutex_lock(&lock);
    running = false;
    pthread_mutex_unlock(&lock);
    return 0;
}
