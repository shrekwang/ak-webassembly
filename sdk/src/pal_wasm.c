#include "browser.h"
#include <emscripten.h>
#include <pthread.h>
#include <stdlib.h>
#include <time.h>
#include "mbedtls/platform_util.h"

// Only the SDK owner opens sockets. The prestarted receiver shares the RTC
// queues, not a WebSocket or a proxy that must run on the blocked owner.
EM_JS(void *, tcp_connect, (const char *host, uint16_t port, uint32_t ms), {
    return self.transport.connect(UTF8ToString(host), port, ms >>> 0);
});
EM_JS(int, tcp_send, (void *id, const uint8_t *src, size_t len, uint32_t ms), {
    return self.transport.io(id, 2, HEAPU8.subarray(src, src + len), ms >>> 0);
});
EM_JS(int, tcp_recv, (void *id, uint8_t *dst, size_t len, uint32_t ms), {
    return self.transport.io(id, 1, HEAPU8.subarray(dst, dst + len), ms >>> 0);
});
EM_JS(int, tcp_poll, (void *id, int events, uint32_t ms), {
    return self.transport.io(id, events, null, ms >>> 0);
});
EM_JS(void, tcp_close, (void *id), { self.transport.close(id); });

static uint64_t monotonic_ms(void) { return (uint64_t)emscripten_get_now(); }
static uint64_t utc_ms(void)
{
    struct timespec now;
    if (clock_gettime(CLOCK_REALTIME, &now) || now.tv_sec <= 0) return 0;
    return (uint64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static void sleep_ms(uint32_t ms)
{
    struct timespec delay = {ms / 1000, (ms % 1000) * 1000000L};
    if (ms) nanosleep(&delay, NULL);
}

static void *mutex_create(void)
{
    pthread_mutex_t *m = malloc(sizeof(*m));
    pthread_mutexattr_t attr;
    if (!m) return NULL;
    if (pthread_mutexattr_init(&attr)) { free(m); return NULL; }
    int failed = pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE) ||
                 pthread_mutex_init(m, &attr);
    pthread_mutexattr_destroy(&attr);
    if (failed) { free(m); return NULL; }
    return m;
}

static void mutex_lock(void *m) { pthread_mutex_lock(m); }
static void mutex_unlock(void *m) { pthread_mutex_unlock(m); }
static void mutex_destroy(void *m) { pthread_mutex_destroy(m); free(m); }

static int thread_create(void **handle, void *(*fn)(void *), void *arg)
{
    pthread_t *thread = malloc(sizeof(*thread));
    if (!thread) return -1;
    int rc = pthread_create(thread, NULL, fn, arg);
    if (rc) { free(thread); return rc; }
    *handle = thread;
    return 0;
}

static int thread_join(void *handle)
{
    int rc = pthread_join(*(pthread_t *)handle, NULL);
    free(handle);
    return rc;
}

// iot_init also binds cJSON to this allocator. Wipe all PAL allocations,
// including transient ATOP responses and decoded JSON strings, on release.
typedef union { size_t size; max_align_t align; } header_t;
static void *allocate(size_t size)
{
    if (size > SIZE_MAX - sizeof(header_t)) return NULL;
    header_t *h = malloc(sizeof(*h) + size);
    if (!h) return NULL;
    h->size = size;
    return h + 1;
}

static void release(void *ptr)
{
    if (!ptr) return;
    header_t *h = (header_t *)ptr - 1;
    mbedtls_platform_zeroize(ptr, h->size);
    free(h);
}

const pal_t wasm_pal = {
    .tcp_connect = tcp_connect, .tcp_send = tcp_send, .tcp_recv = tcp_recv,
    .tcp_close = tcp_close, .tcp_poll = tcp_poll,
    .time_ms = monotonic_ms, .wal_clock_time = utc_ms, .sleep_ms = sleep_ms,
    .malloc = allocate, .free = release,
    .mutex_create = mutex_create, .mutex_lock = mutex_lock,
    .mutex_unlock = mutex_unlock, .mutex_destroy = mutex_destroy,
    .thread_create = thread_create, .thread_join = thread_join,
};
