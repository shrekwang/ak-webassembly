#include "browser.h"
#include <emscripten.h>
#include <string.h>
#include "mbedtls/entropy.h"
#include "mbedtls/platform.h"
#include "mbedtls/ssl.h"
#include "psa/crypto.h"

static mbedtls_x509_crt roots;

EM_JS(int, fill_random, (unsigned char *dst, size_t len), {
    try {
        // Web Crypto does not accept a view into shared Wasm memory.
        HEAPU8.set(crypto.getRandomValues(new Uint8Array(len)), dst);
        return 0;
    } catch { return -1; }
});

int mbedtls_hardware_poll(void *ctx, unsigned char *out, size_t len, size_t *written)
{
    (void)ctx;
    *written = 0;
    if (fill_random(out, len)) return MBEDTLS_ERR_ENTROPY_SOURCE_FAILED;
    *written = len;
    return 0;
}

static mbedtls_time_t utc_seconds(mbedtls_time_t *out)
{
    mbedtls_time_t now = wasm_pal.wal_clock_time() / 1000;
    if (out) *out = now;
    return now;
}

int browser_tls_init(const unsigned char *pem, size_t length)
{
    mbedtls_x509_crt_init(&roots);
    if (!length || memchr(pem, 0, length) || !utc_seconds(NULL) ||
        mbedtls_platform_set_time(utc_seconds) || psa_crypto_init() != PSA_SUCCESS ||
        mbedtls_x509_crt_parse(&roots, pem, length + 1) != 0) return -1;
    return 0;
}

void browser_attach(void *config)
{
    mbedtls_ssl_conf_ca_chain(config, &roots, NULL);
    mbedtls_ssl_conf_authmode(config, MBEDTLS_SSL_VERIFY_REQUIRED);
}

void browser_tls_free(void)
{
    mbedtls_x509_crt_free(&roots);
}
