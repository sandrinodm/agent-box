#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#elif defined(__linux__)
#define _DEFAULT_SOURCE
#endif

#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

enum {
    KEY_UP = 256,
    KEY_DOWN,
    KEY_LEFT,
    KEY_RIGHT,
    KEY_DELETE,
    KEY_HOME,
    KEY_END,
    KEY_PAGE_UP,
    KEY_PAGE_DOWN,
    KEY_RESIZE,
    KEY_EOF,
    KEY_CLICK,
    KEY_WHEEL_UP,
    KEY_WHEEL_DOWN,
    INPUT_TIMEOUT = -1,
    INPUT_IGNORED = -2,
    ESCAPE = 27,
    ESCAPE_TIMEOUT_MS = 60,
    RESIZE_INTERVAL_MS = 125,
    SGR_LEFT_BUTTON = 0,
    SGR_WHEEL_UP = 64,
    SGR_WHEEL_DOWN = 65,
};

static const char enter_screen[] = "\033[?1049h\033[?25l\033[?2004h\033[?1006h\033[?1000h";
static const char leave_screen[] = "\033[?1000l\033[?1006l\033[0m\033[?2004l\033[?1049l\033[?25h";
static const char paste_end[] = "\033[201~";
static const int caught_signals[] = { SIGINT, SIGTERM, SIGHUP, SIGQUIT, SIGTSTP };
#define SIGNAL_COUNT (sizeof(caught_signals) / sizeof(caught_signals[0]))

static struct sigaction saved_signals[SIGNAL_COUNT];
static struct termios saved_mode;
static struct winsize viewport;
static volatile sig_atomic_t pending_signal;
static bool registered_exit;
static bool active;
static size_t installed_handlers;
static bool pasting;
static size_t paste_match;
static bool queued_escape;
static int click_column;
static int click_row;
static int utf8_continuations;

static bool write_output(const void *data, size_t length, bool restoring) {
    const uint8_t *bytes = data;
    while (length > 0 && (restoring || !pending_signal)) {
        ssize_t written = write(STDOUT_FILENO, bytes, length);
        if (written < 0 && errno == EINTR) {
            continue;
        }
        if (written <= 0) {
            return false;
        }
        bytes += written;
        length -= (size_t)written;
    }
    return length == 0;
}

static void remember_signal(int signal) {
    if (!pending_signal) {
        pending_signal = signal;
    }
}

static sigset_t signal_mask(void) {
    sigset_t mask;
    sigemptyset(&mask);
    for (size_t index = 0; index < SIGNAL_COUNT; index++) {
        sigaddset(&mask, caught_signals[index]);
    }
    return mask;
}

// Block the terminal signals during transitions so the shell never sees a partial teardown.
static void restore_terminal(void) {
    sigset_t mask = signal_mask();
    sigset_t previous_mask;
    bool blocked = sigprocmask(SIG_BLOCK, &mask, &previous_mask) == 0;
    if (active) {
        write_output(leave_screen, sizeof(leave_screen) - 1, true);
        while (tcsetattr(STDIN_FILENO, TCSAFLUSH, &saved_mode) < 0 && errno == EINTR) {}
        active = false;
    }
    while (installed_handlers > 0) {
        size_t index = --installed_handlers;
        sigaction(caught_signals[index], &saved_signals[index], NULL);
    }

    int signal = pending_signal;
    pending_signal = 0;
    if (blocked) {
        sigprocmask(SIG_SETMASK, &previous_mask, NULL);
    }
    if (signal) {
        raise(signal);
    }
}

static bool update_viewport(void) {
    struct winsize size = {0};
    ioctl(STDOUT_FILENO, TIOCGWINSZ, &size);
    if (!size.ws_col) {
        size.ws_col = 80;
    }
    if (!size.ws_row) {
        size.ws_row = 24;
    }

    bool changed = size.ws_col != viewport.ws_col || size.ws_row != viewport.ws_row;
    viewport = size;
    return changed;
}

int32_t abx_wizard_begin(void) {
    if (active || !isatty(STDIN_FILENO) || !isatty(STDOUT_FILENO)) {
        return 0;
    }

    pid_t foreground = tcgetpgrp(STDIN_FILENO);
    if (foreground > 0 && foreground != getpgrp()) {
        return 0;
    }
    if (tcgetattr(STDIN_FILENO, &saved_mode) < 0) {
        return 0;
    }
    if (!registered_exit) {
        if (atexit(restore_terminal) != 0) {
            return 0;
        }
        registered_exit = true;
    }

    sigset_t mask = signal_mask();
    sigset_t previous_mask;
    if (sigprocmask(SIG_BLOCK, &mask, &previous_mask) < 0) {
        return 0;
    }

    struct sigaction action = { .sa_handler = remember_signal, .sa_mask = mask };
    while (installed_handlers < SIGNAL_COUNT &&
           sigaction(caught_signals[installed_handlers], &action, &saved_signals[installed_handlers]) == 0) {
        installed_handlers++;
    }

    struct termios mode = saved_mode;
    mode.c_lflag &= ~(ECHO | ECHONL | ICANON | IEXTEN | ISIG);
    mode.c_iflag &= ~(ICRNL | INLCR | IGNCR | IXON | IXOFF | ISTRIP);
    mode.c_cc[VMIN] = 1;
    mode.c_cc[VTIME] = 0;

    if (installed_handlers == SIGNAL_COUNT && tcsetattr(STDIN_FILENO, TCSAFLUSH, &mode) == 0) {
        active = true;
        pasting = false;
        paste_match = 0;
        queued_escape = false;
        click_column = 0;
        click_row = 0;
        utf8_continuations = 0;
        update_viewport();
        if (write_output(enter_screen, sizeof(enter_screen) - 1, false)) {
            sigprocmask(SIG_SETMASK, &previous_mask, NULL);
            return 1;
        }
    }

    restore_terminal();
    sigprocmask(SIG_SETMASK, &previous_mask, NULL);
    return 0;
}

int32_t abx_wizard_end(void) {
    restore_terminal();
    return 0;
}

int32_t abx_wizard_columns(void) {
    return viewport.ws_col;
}

int32_t abx_wizard_rows(void) {
    return viewport.ws_row;
}

int32_t abx_wizard_click_column(void) {
    return click_column;
}

int32_t abx_wizard_click_row(void) {
    return click_row;
}

int32_t abx_wizard_write(const uint8_t *bytes, size_t length) {
    return write_output(bytes, length, false) ? 0 : -1;
}

int32_t abx_wizard_wait_enter(void) {
    struct pollfd input = { .fd = STDIN_FILENO, .events = POLLIN };
    for (;;) {
        int ready = poll(&input, 1, -1);
        if (ready < 0) {
            if (errno == EINTR) {
                continue;
            }
            return -1;
        }
        if (input.revents & POLLNVAL) {
            return -1;
        }
        if (input.revents & (POLLIN | POLLHUP | POLLERR)) {
            uint8_t byte;
            ssize_t count = read(STDIN_FILENO, &byte, 1);
            if (count == 0) {
                return 0;
            }
            if (count < 0) {
                if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
                    continue;
                }
                return -1;
            }
            if (byte == '\n' || byte == '\r') {
                return 0;
            }
        }
    }
}

static bool tstp_ignored(void) {
    for (size_t index = 0; index < installed_handlers; index++) {
        if (caught_signals[index] == SIGTSTP) {
            return (saved_signals[index].sa_flags & SA_SIGINFO) == 0 &&
                   saved_signals[index].sa_handler == SIG_IGN;
        }
    }
    return false;
}

static int read_byte(int timeout_ms) {
    struct pollfd input = { .fd = STDIN_FILENO, .events = POLLIN };
    if (pending_signal) {
        return KEY_EOF;
    }

    int ready = poll(&input, 1, timeout_ms);
    if (pending_signal) {
        return KEY_EOF;
    }
    if (ready == 0 || (ready < 0 && errno == EINTR)) {
        return INPUT_TIMEOUT;
    }
    if (ready < 0 || !(input.revents & POLLIN)) {
        return KEY_EOF;
    }

    uint8_t byte;
    ssize_t count = read(STDIN_FILENO, &byte, 1);
    if (count < 0 && (errno == EINTR || errno == EAGAIN)) {
        return INPUT_TIMEOUT;
    }
    return count == 1 ? byte : KEY_EOF;
}

static int64_t monotonic_ms(void) {
    struct timespec now = {0};
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int read_before(int64_t deadline) {
    int64_t remaining = deadline - monotonic_ms();
    return remaining > 0 ? read_byte((int)remaining) : INPUT_TIMEOUT;
}

static int mouse_event(int button, int column, int row) {
    if (column <= 0 || column > viewport.ws_col || row <= 0 || row > viewport.ws_row) {
        return INPUT_IGNORED;
    }

    switch (button) {
        case SGR_LEFT_BUTTON:
            click_column = column;
            click_row = row;
            return KEY_CLICK;
        case SGR_WHEEL_UP: return KEY_WHEEL_UP;
        case SGR_WHEEL_DOWN: return KEY_WHEEL_DOWN;
        default: return INPUT_IGNORED;
    }
}

static int sgr_mouse_key(int64_t deadline) {
    int parameters[3] = {0};
    size_t index = 0;
    bool digits = false;
    bool valid = true;
    while (true) {
        int byte = read_before(deadline);
        if (byte == KEY_EOF || byte == INPUT_TIMEOUT) {
            return byte == KEY_EOF ? KEY_EOF : INPUT_IGNORED;
        }
        if (byte == ESCAPE) {
            queued_escape = true;
            return INPUT_IGNORED;
        }
        if (byte >= '@' && byte <= '~') {
            return byte == 'M' && valid && index == 2 && digits
                ? mouse_event(parameters[0], parameters[1], parameters[2])
                : INPUT_IGNORED;
        }
        if (!valid) {
            continue;
        }
        if (byte >= '0' && byte <= '9') {
            parameters[index] = parameters[index] * 10 + byte - '0';
            valid = parameters[index] <= UINT16_MAX;
            digits = true;
        } else if (byte == ';' && index < 2 && digits) {
            index++;
            digits = false;
        } else {
            valid = false;
        }
    }
}

// Terminals that ignore SGR mouse mode may send the older three-byte reports.
static int discard_legacy_mouse(int64_t deadline) {
    for (int index = 0; index < 3; index++) {
        int byte = read_before(deadline);
        if (byte == KEY_EOF || byte == INPUT_TIMEOUT) {
            return byte == KEY_EOF ? KEY_EOF : INPUT_IGNORED;
        }
        if (byte == ESCAPE) {
            queued_escape = true;
            return INPUT_IGNORED;
        }
    }
    return INPUT_IGNORED;
}

static int tilde_key(int parameter) {
    switch (parameter) {
        case 1:
        case 7: return KEY_HOME;
        case 3: return KEY_DELETE;
        case 4:
        case 8: return KEY_END;
        case 5: return KEY_PAGE_UP;
        case 6: return KEY_PAGE_DOWN;
        case 200:
            pasting = true;
            paste_match = 0;
            return INPUT_IGNORED;
        default: return INPUT_IGNORED;
    }
}

static int sequence_key(int final, int parameter) {
    switch (final) {
        case 'A': return KEY_UP;
        case 'B': return KEY_DOWN;
        case 'C': return KEY_RIGHT;
        case 'D': return KEY_LEFT;
        case 'F': return KEY_END;
        case 'H': return KEY_HOME;
        case '~': return tilde_key(parameter);
        default: return INPUT_IGNORED;
    }
}

static int escape_key(void) {
    int64_t deadline = monotonic_ms() + ESCAPE_TIMEOUT_MS;
    int prefix = read_byte(ESCAPE_TIMEOUT_MS);
    if (prefix == ESCAPE) {
        queued_escape = true;
        return ESCAPE;
    }
    if (prefix == INPUT_TIMEOUT) {
        return ESCAPE;
    }
    if (prefix != '[' && prefix != 'O') {
        return prefix == KEY_EOF ? KEY_EOF : INPUT_IGNORED;
    }

    int byte = read_before(deadline);
    if (prefix == '[' && byte == '<') {
        return sgr_mouse_key(deadline);
    }
    if (prefix == '[' && byte == 'M') {
        return discard_legacy_mouse(deadline);
    }

    int parameter = 0;
    bool first_parameter = true;
    for (; byte != KEY_EOF && byte != INPUT_TIMEOUT; byte = read_before(deadline)) {
        if (byte == ESCAPE) {
            queued_escape = true;
            return INPUT_IGNORED;
        }
        if (byte >= '@' && byte <= '~') {
            return sequence_key(byte, parameter);
        }
        if (byte >= '0' && byte <= '9') {
            if (first_parameter && parameter <= 999) {
                parameter = parameter * 10 + byte - '0';
            }
        } else {
            first_parameter = false;
        }
    }
    return byte == KEY_EOF ? KEY_EOF : INPUT_IGNORED;
}

// Display a placeholder for non-ASCII characters so the box name validator rejects them.
static int text_key(int byte) {
    if (byte >= 0x80 && byte <= 0xbf && utf8_continuations > 0) {
        utf8_continuations--;
        return INPUT_IGNORED;
    }
    utf8_continuations = 0;
    if (byte < 0x80) {
        return byte;
    }
    if (byte >= 0xc2 && byte <= 0xdf) {
        utf8_continuations = 1;
    } else if (byte >= 0xe0 && byte <= 0xef) {
        utf8_continuations = 2;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
        utf8_continuations = 3;
    }
    return '?';
}

static int paste_key(int byte, bool text_mode) {
    if (byte == paste_end[paste_match]) {
        utf8_continuations = 0;
        paste_match++;
        if (paste_match == sizeof(paste_end) - 1) {
            pasting = false;
            paste_match = 0;
        }
        return INPUT_IGNORED;
    }

    if (paste_match > 0) {
        paste_match = byte == ESCAPE ? 1 : 0;
        return INPUT_IGNORED;
    }

    if (!text_mode || byte < ' ' || byte == 0x7f) {
        utf8_continuations = 0;
        return INPUT_IGNORED;
    }
    return text_key(byte);
}

int32_t abx_wizard_read_key(int32_t text_mode) {
    while (active) {
        if (pending_signal == SIGTSTP) {
            // Restore the shell's terminal before raising SIGTSTP, then repaint after SIGCONT.
            restore_terminal();
            return abx_wizard_begin() ? KEY_RESIZE : KEY_EOF;
        }
        if (pending_signal) {
            return KEY_EOF;
        }
        if (update_viewport()) {
            return KEY_RESIZE;
        }

        int byte = queued_escape ? ESCAPE : read_byte(RESIZE_INTERVAL_MS);
        queued_escape = false;
        if (pending_signal == SIGTSTP) {
            continue;
        }
        if (byte == KEY_EOF) {
            return KEY_EOF;
        }
        if (byte == INPUT_TIMEOUT) {
            continue;
        }
        if (!pasting && byte == 26) {
            if (!tstp_ignored()) {
                pending_signal = SIGTSTP;
            }
            continue;
        }
        int key = byte;
        if (pasting) {
            key = paste_key(byte, text_mode != 0);
        } else if (byte == ESCAPE) {
            utf8_continuations = 0;
            key = escape_key();
        } else if (text_mode) {
            key = text_key(byte);
        }

        if (pending_signal == SIGTSTP) {
            continue;
        }
        if (key != INPUT_IGNORED) {
            return key;
        }
    }
    return KEY_EOF;
}
